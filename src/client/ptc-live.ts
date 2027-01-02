// Native DSH `tool-call` projection for bridged PTC (`agy-mcp-*`) dispatches.
//
// Each bridge `rootCallId` is one conversation context; every dispatch lives in a
// unique `rootCallId + subCallId` key carrying its REAL `parentCallId`, and the
// call tree is rebuilt from those edges on view: siblings stay siblings, nested
// calls stay under their parent, duplicates/replays/terminal-only pages are
// idempotent, and a native root for the same id suppresses our node (the native
// tool node renders it). Closed steps/turns mark unfinished calls Interrupted.

import { asEvent, matchAgyPtcDispatchRoot, matchAgyPtcNativeRoot } from './ptc-trace-extract.ts';
import { registerConversationDefinitions, type ClientContextLike } from './translate-context.ts';

export const PTC_LIVE_KIND = 'agy-ptc-live';
/** The bridge executes PTC-collapsed tools as a `run_code` root; the virtual root names that call. */
export const PTC_VIRTUAL_ROOT_NAME = 'run_code';

type Rec = Record<string, unknown>;

const PTC_START = 'tool/ptc-dispatch-start';
const PTC_END = 'tool/ptc-dispatch';
const EMPTY_ARGS_RAW = '{}';
/** Mirrors dsh-client-ui-chat `CHAT_SYNTHETIC_SEQ_OFFSETS.interruptedFollowup`. */
const INTERRUPTED_SEQ_OFFSET = -0.8;
const MAX_TREE_DEPTH = 64;

/** Duck-typed sealed `PartialArguments` view matching `dsh-client-ui-chat` / `dsh-client-ui-tool`. */
export interface SealedToolArgs {
	readonly object: Rec; readonly isSealed: true; readonly invalid: false;
	closed(): true; keys(): string[]; has(key: string): boolean; complete(key: string): boolean;
	stringLength(key: string): number | undefined; stringExceeds(key: string, maxLength: number): boolean;
	text(key: string): string | undefined; textPrefix(key: string, maxLength: number): string | undefined;
	value(key: string): unknown; append(): never; settle(): SealedToolArgs; refresh(): false;
}

function isRec(value: unknown): value is Rec {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(obj: Rec, key: string): unknown {
	return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseObjectArgs(raw: unknown): Rec {
	if (isRec(raw)) return raw;
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed.startsWith('{')) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (isRec(parsed)) return parsed;
			} catch {
				return {};
			}
		}
	}
	return {};
}

function serializeArgs(raw: unknown): string {
	if (typeof raw === 'string') return raw;
	try {
		return JSON.stringify(raw ?? {});
	} catch {
		return EMPTY_ARGS_RAW;
	}
}

export function createSealedToolArgs(raw: unknown): SealedToolArgs {
	const object = parseObjectArgs(raw);
	const view: SealedToolArgs = {
		object, isSealed: true, invalid: false, closed: () => true, keys: () => Object.keys(object),
		has: (key) => Object.prototype.hasOwnProperty.call(object, key),
		complete: (key) => Object.prototype.hasOwnProperty.call(object, key),
		stringLength: (key) => { const v = own(object, key); return typeof v === 'string' ? v.length : undefined; },
		stringExceeds: (key, maxLength) => { const v = own(object, key); return typeof v === 'string' && v.length > maxLength; },
		text: (key) => { const v = own(object, key); return typeof v === 'string' ? v : undefined; },
		textPrefix: (key, maxLength) => { const v = own(object, key); return typeof v === 'string' ? v.slice(0, Math.max(0, maxLength)) : undefined; },
		value: (key) => own(object, key),
		append: () => { throw new Error('SealedToolArgs: cannot append to a sealed view'); },
		settle: () => view,
		refresh: () => false,
	};
	return view;
}

const EMPTY_ARGS: SealedToolArgs = createSealedToolArgs({});

export interface PtcDispatchEntry {
	readonly rootCallId: string;
	/** Real parent call id: the bridge root for top-level dispatches, the enclosing call otherwise. */
	readonly parentCallId: string;
	readonly subCallId: string;
	readonly name: string;
	readonly argsRaw: string;
	readonly args: SealedToolArgs;
	readonly hasArgs: boolean;
	readonly startTime: number | null;
	readonly endTime: number | null;
	readonly seq: number;
	readonly settled: boolean;
	readonly content: readonly unknown[];
	readonly meta?: unknown;
	readonly isError: boolean;
	readonly error?: unknown;
}

export interface PtcLiveState {
	/** Earliest matched event seq, used as the chat anchor. */
	readonly seq: number;
	readonly rootCallId: string;
	/** True once a native root for the same id exists; the native tool node owns the rendering. */
	readonly nativeRoot: boolean;
	/** Unique `rootCallId + subCallId` keys in first-seen order. */
	readonly order: readonly string[];
	readonly byKey: Readonly<Record<string, PtcDispatchEntry>>;
}

interface DispatchRef {
	readonly rootCallId: string;
	readonly subCallId: string;
	readonly data: Rec;
	readonly time: number | null;
	readonly seq: number | undefined;
}

function entryKey(rootCallId: string, subCallId: string): string {
	return `${rootCallId}\u0000${subCallId}`;
}

function emptyLiveState(seq: number): PtcLiveState {
	return { seq, rootCallId: '', nativeRoot: false, order: [], byKey: {} };
}

function withSeq(prev: PtcLiveState | undefined, evSeq: number | undefined): PtcLiveState {
	if (prev === undefined) return emptyLiveState(evSeq ?? 0);
	if (evSeq === undefined || evSeq >= prev.seq) return prev;
	return { ...prev, seq: evSeq };
}

function parentCallIdOf(data: Rec, rootCallId: string): string {
	const raw = own(data, 'parentCallId');
	return typeof raw === 'string' && raw !== '' ? raw : rootCallId;
}

function dispatchName(data: Rec, existing: PtcDispatchEntry | undefined): string {
	const raw = own(data, 'name');
	return typeof raw === 'string' && raw !== '' ? raw : (existing?.name ?? '');
}

interface DispatchArgs {
	readonly argsRaw: string;
	readonly args: SealedToolArgs;
	readonly hasArgs: boolean;
}

function dispatchArgs(data: Rec, existing: PtcDispatchEntry | undefined): DispatchArgs {
	const incoming = own(data, 'arguments');
	const hasIncoming = Object.prototype.hasOwnProperty.call(data, 'arguments') && incoming !== undefined;
	if (existing !== undefined && existing.hasArgs && !hasIncoming) {
		return { argsRaw: existing.argsRaw, args: existing.args, hasArgs: true };
	}
	return {
		argsRaw: serializeArgs(incoming),
		args: createSealedToolArgs(incoming),
		hasArgs: existing?.hasArgs === true || hasIncoming,
	};
}

function putEntry(prev: PtcLiveState, ref: DispatchRef, entry: PtcDispatchEntry, known: boolean): PtcLiveState {
	const key = entryKey(ref.rootCallId, ref.subCallId);
	return {
		...prev,
		rootCallId: prev.rootCallId === '' ? ref.rootCallId : prev.rootCallId,
		order: known ? prev.order : [...prev.order, key],
		byKey: { ...prev.byKey, [key]: entry },
	};
}

function mergeDispatchStart(
	prev: PtcLiveState,
	existing: PtcDispatchEntry | undefined,
	ref: DispatchRef,
): PtcLiveState {
	const name = dispatchName(ref.data, existing);
	const args = dispatchArgs(ref.data, existing);
	const parentCallId = parentCallIdOf(ref.data, ref.rootCallId);
	const startTime =
		ref.time === null
			? (existing?.startTime ?? null)
			: existing === undefined || existing.startTime === null
				? ref.time
				: Math.min(existing.startTime, ref.time);
	const entry: PtcDispatchEntry = existing === undefined
		? {
			rootCallId: ref.rootCallId,
			parentCallId,
			subCallId: ref.subCallId,
			name,
			argsRaw: args.argsRaw,
			args: args.args,
			hasArgs: args.hasArgs,
			startTime,
			endTime: null,
			seq: ref.seq ?? prev.seq,
			settled: false,
			content: [],
			isError: false,
		}
		: {
			...existing,
			// A settled call never loses its recorded outcome to a repeated start.
			name: existing.settled && existing.name !== '' ? existing.name : name,
			argsRaw: existing.hasArgs ? existing.argsRaw : args.argsRaw,
			args: existing.hasArgs ? existing.args : args.args,
			hasArgs: existing.hasArgs || args.hasArgs,
			startTime,
			// A settled call keeps its terminal seq: a late duplicate start is idempotent.
			seq: existing.settled || ref.seq === undefined ? existing.seq : Math.min(existing.seq, ref.seq),
		};
	return putEntry(prev, ref, entry, existing !== undefined);
}

function mergeDispatchEnd(
	prev: PtcLiveState,
	existing: PtcDispatchEntry | undefined,
	ref: DispatchRef,
): PtcLiveState {
	const endSeq = ref.seq ?? existing?.seq ?? prev.seq;
	// A stale duplicate end (older seq than the recorded terminal event) never rewrites the result.
	if (existing !== undefined && existing.settled && existing.seq > endSeq) return prev;
	const args = dispatchArgs(ref.data, existing);
	const errRaw = own(ref.data, 'error');
	const err = errRaw === undefined || errRaw === null ? undefined : errRaw;
	const incomingContent = own(ref.data, 'content');
	const content = Array.isArray(incomingContent) ? incomingContent : (existing?.content ?? []);
	const metaRaw = own(ref.data, 'meta');
	const meta = metaRaw !== undefined ? metaRaw : existing?.meta;
	const entry: PtcDispatchEntry = {
		rootCallId: ref.rootCallId,
		parentCallId: existing?.parentCallId ?? parentCallIdOf(ref.data, ref.rootCallId),
		subCallId: ref.subCallId,
		name: dispatchName(ref.data, existing),
		argsRaw: args.argsRaw,
		args: args.args,
		hasArgs: args.hasArgs,
		startTime: existing?.startTime ?? null,
		endTime: ref.time ?? existing?.endTime ?? null,
		seq: endSeq,
		settled: true,
		content,
		...(meta === undefined ? {} : { meta }),
		isError: own(ref.data, 'isError') === true || err !== undefined,
		...(err === undefined ? {} : { error: err }),
	};
	return putEntry(prev, ref, entry, existing !== undefined);
}

/** Incrementally fold one matched conversation event into the live dispatch state. */
export function foldPtcLiveEvent(prev: PtcLiveState | undefined, event: unknown): PtcLiveState {
	const ev = asEvent(event);
	const evSeq = ev === undefined ? undefined : finiteNumber(own(ev, 'seq'));
	const base = withSeq(prev, evSeq);
	if (ev === undefined) return base;

	const markerRoot = matchAgyPtcNativeRoot(event);
	if (markerRoot !== undefined) {
		if (base.nativeRoot && base.rootCallId === markerRoot) return base;
		return { ...base, nativeRoot: true, rootCallId: base.rootCallId === '' ? markerRoot : base.rootCallId };
	}

	const rootCallId = matchAgyPtcDispatchRoot(event);
	if (rootCallId === undefined) return base;
	const data = isRec(ev.data) ? ev.data : undefined;
	const subCallId = data === undefined ? undefined : own(data, 'subCallId');
	if (data === undefined || typeof subCallId !== 'string' || subCallId === '') return base;

	const key = entryKey(rootCallId, subCallId);
	const existing = base.byKey[key];
	const ref: DispatchRef = {
		rootCallId,
		subCallId,
		data,
		time: finiteNumber(own(ev, 'time')) ?? null,
		seq: evSeq,
	};
	return ev.type === PTC_START
		? mergeDispatchStart(base, existing, ref)
		: ev.type === PTC_END
			? mergeDispatchEnd(base, existing, ref)
			: base;
}

interface InterruptionPoint {
	readonly seq: number;
	readonly time: number | undefined;
}

function pointOf(event: unknown): InterruptionPoint | undefined {
	if (!isRec(event)) return undefined;
	const seq = finiteNumber(own(event, 'seq'));
	if (seq === undefined) return undefined;
	return { seq, time: finiteNumber(own(event, 'time')) };
}

/** Mirrors the native tool node: a closed Step wins over its closed Turn. */
export function resolveInterruption(location: unknown): InterruptionPoint | undefined {
	if (!isRec(location)) return undefined;
	const step = isRec(own(location, 'step')) ? (own(location, 'step') as Rec) : undefined;
	const turn = isRec(own(location, 'turn')) ? (own(location, 'turn') as Rec) : undefined;
	if (location.kind === 'step' && step?.status === 'closed') {
		const point = pointOf(step.end);
		if (point !== undefined) return point;
	}
	if ((location.kind === 'step' || location.kind === 'turn') && turn?.status === 'closed') {
		return pointOf(turn.end);
	}
	return undefined;
}

function coordinatesOf(location: unknown): { turn: number; step: number } {
	if (!isRec(location)) return { turn: 0, step: 0 };
	const turnNode = isRec(own(location, 'turn')) ? (own(location, 'turn') as Rec) : undefined;
	const stepNode = location.kind === 'step' && isRec(own(location, 'step')) ? (own(location, 'step') as Rec) : undefined;
	return {
		turn: (turnNode === undefined ? undefined : finiteNumber(own(turnNode, 'turn'))) ?? 0,
		step: (stepNode === undefined ? undefined : finiteNumber(own(stepNode, 'step'))) ?? 0,
	};
}

function renderBlock(entry: PtcDispatchEntry, view: RenderView, subCalls: readonly Rec[]): Rec {
	const parentCallId = entry.parentCallId;
	if (!entry.settled && view.interruptedAt === undefined) {
		return {
			phase: 'start', callId: entry.subCallId, parentCallId, name: entry.name, argsRaw: entry.argsRaw,
			args: entry.args, turn: view.turn, step: view.step, time: entry.startTime ?? 0, subCalls,
		};
	}
	const interrupted = !entry.settled;
	const at = interrupted ? view.interruptedAt : undefined;
	return {
		kind: 'tool-result',
		seq: at === undefined ? entry.seq : at.seq + INTERRUPTED_SEQ_OFFSET,
		time: at === undefined ? (entry.endTime ?? entry.startTime ?? 0) : (at.time ?? entry.startTime ?? 0),
		callId: entry.subCallId,
		parentCallId,
		name: entry.name,
		args: entry.args,
		call: { name: entry.name, argsRaw: entry.argsRaw },
		callTime: entry.startTime,
		content: at === undefined ? entry.content : [],
		...(at !== undefined || entry.meta === undefined ? {} : { meta: entry.meta }),
		isError: at !== undefined || entry.isError,
		...(at !== undefined
			? { error: { name: 'Interrupted', code: 'interrupted' } }
			: entry.error === undefined ? {} : { error: entry.error }),
		subCalls,
	};
}

interface BuiltTree {
	readonly entries: readonly PtcDispatchEntry[];
	readonly roots: readonly PtcDispatchEntry[];
	readonly children: ReadonlyMap<string, readonly PtcDispatchEntry[]>;
}

/** True when walking the real parent chain from `entry` loops back to it. */
function withinCycle(entry: PtcDispatchEntry, bySub: ReadonlyMap<string, PtcDispatchEntry>): boolean {
	let current = bySub.get(entry.parentCallId);
	for (let depth = 0; current !== undefined && depth <= MAX_TREE_DEPTH; depth++) {
		if (current.subCallId === entry.subCallId) return true;
		current = bySub.get(current.parentCallId);
	}
	return false;
}

/** Rebuild the call forest from real `parentCallId` edges; the bridge root itself stays implicit. */
function buildTree(state: PtcLiveState): BuiltTree {
	const entries: PtcDispatchEntry[] = [];
	for (const key of state.order) {
		const entry = state.byKey[key];
		if (entry !== undefined) entries.push(entry);
	}
	const bySub = new Map<string, PtcDispatchEntry>();
	for (const entry of entries) {
		if (!bySub.has(entry.subCallId)) bySub.set(entry.subCallId, entry);
	}
	const children = new Map<string, PtcDispatchEntry[]>();
	const roots: PtcDispatchEntry[] = [];
	for (const entry of entries) {
		const parent = entry.parentCallId;
		const attachable =
			parent !== '' &&
			parent !== entry.subCallId &&
			parent !== state.rootCallId &&
			bySub.has(parent) &&
			!withinCycle(entry, bySub);
		if (!attachable) {
			roots.push(entry);
			continue;
		}
		const list = children.get(parent);
		if (list === undefined) children.set(parent, [entry]);
		else list.push(entry);
	}
	return { entries, roots, children };
}

interface RenderView {
	readonly children: ReadonlyMap<string, readonly PtcDispatchEntry[]>;
	readonly interruptedAt: InterruptionPoint | undefined;
	readonly turn: number;
	readonly step: number;
	readonly depth: number;
	readonly path: Set<string>;
}

function renderEntry(entry: PtcDispatchEntry, view: RenderView): Rec {
	const subCalls: Rec[] = [];
	if (view.depth < MAX_TREE_DEPTH && !view.path.has(entry.subCallId)) {
		view.path.add(entry.subCallId);
		for (const child of view.children.get(entry.subCallId) ?? []) subCalls.push(renderEntry(child, { ...view, depth: view.depth + 1 }));
		view.path.delete(entry.subCallId);
	}
	return renderBlock(entry, view, subCalls);
}

function firstStartOf(entries: readonly PtcDispatchEntry[]): number | null {
	let first: number | null = null;
	for (const entry of entries) {
		if (entry.startTime !== null && (first === null || entry.startTime < first)) first = entry.startTime;
	}
	return first;
}

function lastEndOf(entries: readonly PtcDispatchEntry[]): { seq: number; time: number } | undefined {
	let last: { seq: number; time: number } | undefined;
	for (const entry of entries) {
		const time = entry.endTime ?? entry.startTime;
		if (last === undefined || entry.seq >= last.seq) {
			last = { seq: entry.seq, time: time ?? last?.time ?? 0 };
		}
	}
	return last;
}

function virtualRoot(
	rootCallId: string,
	tree: BuiltTree,
	subCalls: readonly Rec[],
	interruptedAt: InterruptionPoint | undefined,
	turn: number,
	step: number,
): Rec {
	const firstStart = firstStartOf(tree.entries);
	const settledEvery = tree.entries.length > 0 && tree.entries.every((entry) => entry.settled);
	if (settledEvery) {
		const last = lastEndOf(tree.entries);
		return {
			kind: 'tool-result',
			seq: last?.seq ?? 0,
			time: last?.time ?? firstStart ?? 0,
			callId: rootCallId,
			name: PTC_VIRTUAL_ROOT_NAME,
			args: EMPTY_ARGS,
			call: { name: PTC_VIRTUAL_ROOT_NAME, argsRaw: EMPTY_ARGS_RAW },
			callTime: firstStart,
			content: [],
			isError: tree.entries.some((entry) => entry.isError),
			subCalls,
		};
	}
	if (interruptedAt !== undefined) {
		return {
			kind: 'tool-result',
			seq: interruptedAt.seq + INTERRUPTED_SEQ_OFFSET,
			time: interruptedAt.time ?? firstStart ?? 0,
			callId: rootCallId,
			name: PTC_VIRTUAL_ROOT_NAME,
			args: EMPTY_ARGS,
			call: { name: PTC_VIRTUAL_ROOT_NAME, argsRaw: EMPTY_ARGS_RAW },
			callTime: firstStart,
			content: [],
			isError: true,
			error: { name: 'Interrupted', code: 'interrupted' },
			subCalls,
		};
	}
	return {
		phase: 'start',
		callId: rootCallId,
		name: PTC_VIRTUAL_ROOT_NAME,
		argsRaw: EMPTY_ARGS_RAW,
		args: EMPTY_ARGS,
		turn,
		step,
		time: firstStart ?? 0,
		subCalls,
	};
}

interface NodeContextLike {
	readonly key: string;
	readonly id: string;
	readonly state?: PtcLiveState;
	readonly start?: { readonly location?: unknown };
	readonly matches?: ReadonlyArray<{ readonly location?: unknown }>;
	readonly current?: { get(target: string): Rec | null | undefined };
}

/** A materialized chat target may never be withdrawn: hide it under the same key instead. */
function hiddenNode(current: Rec | null | undefined): Rec | null {
	if (current === null || current === undefined) return null;
	return current.visibility === 'hidden' ? current : { ...current, visibility: 'hidden' };
}

function buildLiveNode(context: NodeContextLike): Rec | null {
	const state = context.state;
	const current = context.current?.get('chat');
	if (state === undefined || state.nativeRoot || state.order.length === 0) return hiddenNode(current);
	const location = context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' };
	const interruptedAt = resolveInterruption(location);
	const { turn, step } = coordinatesOf(location);
	const tree = buildTree(state);
	const view: RenderView = {
		children: tree.children,
		interruptedAt,
		turn,
		step,
		depth: 0,
		path: new Set<string>(),
	};
	const subCalls = tree.roots.map((entry) => renderEntry(entry, view));
	const rootCallId = state.rootCallId === '' ? context.id : state.rootCallId;
	const root = virtualRoot(rootCallId, tree, subCalls, interruptedAt, turn, step);
	// Native `kind: 'tool-call'` so ui-chat groups and ui-tool renders it like a
	// host tool call without cutting a backend step.
	return {
		key: context.key,
		kind: 'tool-call',
		id: context.id,
		target: 'chat',
		anchorSeq: state.seq,
		location,
		visibility: 'visible',
		data: { root },
	};
}

function matchDispatchEvent(event: unknown): { id: string; role: 'start' } | null {
	const root = matchAgyPtcDispatchRoot(event);
	// `start` for both dispatch phases: a paginated window that only carries the
	// terminal dispatch event still materializes the settled card.
	return root === undefined ? null : { id: root, role: 'start' };
}

function matchNativeRootEvent(event: unknown): { id: string; role: 'start' } | null {
	const root = matchAgyPtcNativeRoot(event);
	return root === undefined ? null : { id: root, role: 'start' };
}

export function ptcLiveDefinition(): Record<string, unknown> {
	return {
		kind: PTC_LIVE_KIND,
		target: 'chat',
		match: {
			[PTC_START]: matchDispatchEvent,
			[PTC_END]: matchDispatchEvent,
			'tool/call': matchNativeRootEvent,
			'tool/result': matchNativeRootEvent,
			'assistant/live-chunk': matchNativeRootEvent,
		},
		publication: () => 'immediate',
		start: (_context: unknown, match: { readonly event?: unknown }) => foldPtcLiveEvent(undefined, match?.event),
		update: (context: { readonly state?: PtcLiveState }, match: { readonly event?: unknown }) =>
			foldPtcLiveEvent(context.state, match?.event),
		buildViewNode: (context: NodeContextLike) => buildLiveNode(context),
	};
}

export function installPtcLiveNodes(ctx: ClientContextLike, _localeNs?: string): () => void {
	return registerConversationDefinitions(ctx, 'ptc-live', () => [ptcLiveDefinition()]);
}
