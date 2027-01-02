// Minimal event matchers for bridged PTC (`agy-mcp-*`) dispatch projection.
//
// DOM/React-free and deliberately free of argument text, trace summaries, log
// lines and redaction helpers: this module only answers "which bridge root does
// this event belong to?". Turn-tail extraction, call merging and status folding
// stay out on purpose — the live node projection needs the identity, not a trace.

type Rec = Record<string, unknown>;

const PTC_START = 'tool/ptc-dispatch-start';
const PTC_END = 'tool/ptc-dispatch';
const AGY_MCP_PREFIX = 'agy-mcp-';

function isRec(value: unknown): value is Rec {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(obj: Rec, key: string): unknown {
	return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function recField(obj: Rec | undefined, key: string): Rec | undefined {
	const value = obj === undefined ? undefined : own(obj, key);
	return isRec(value) ? value : undefined;
}

/** Unwrap `{ event }` envelopes (trace entries) and bare session events alike. */
export function asEvent(entry: unknown): Rec | undefined {
	if (!isRec(entry)) return undefined;
	const inner = entry.event;
	if (isRec(inner) && typeof inner.type === 'string') return inner;
	if (typeof entry.type === 'string') return entry;
	return undefined;
}

function agyMcpRoot(value: unknown): string | undefined {
	return typeof value === 'string' && value.startsWith(AGY_MCP_PREFIX) ? value : undefined;
}

/** Return the `agy-mcp-` rootCallId for a valid PTC dispatch event, else undefined. */
export function matchAgyPtcDispatchRoot(event: unknown): string | undefined {
	const ev = asEvent(event);
	if (ev === undefined) return undefined;
	const kind = ev.type;
	if (kind !== PTC_START && kind !== PTC_END) return undefined;
	const data = recField(ev, 'data');
	if (data === undefined) return undefined;
	const root = agyMcpRoot(own(data, 'rootCallId'));
	if (root === undefined) return undefined;
	const subCallId = own(data, 'subCallId');
	return typeof subCallId === 'string' && subCallId !== '' ? root : undefined;
}

/** Return the `agy-mcp-` rootCallId when a native tool surface already carries it. */
export function matchAgyPtcNativeRoot(event: unknown): string | undefined {
	const ev = asEvent(event);
	if (ev === undefined) return undefined;
	const kind = ev.type;
	if (kind === 'tool/call') {
		const data = recField(ev, 'data');
		return data === undefined ? undefined : agyMcpRoot(own(data, 'callId'));
	}
	if (kind === 'tool/result') {
		const source = recField(recField(recField(ev, 'data'), 'message'), 'source');
		return source === undefined ? undefined : agyMcpRoot(own(source, 'callId'));
	}
	if (kind === 'assistant/live-chunk') {
		const chunk = recField(recField(ev, 'data'), 'chunk');
		if (chunk === undefined) return undefined;
		const chunkType = own(chunk, 'type');
		if (chunkType === 'block-end') {
			const block = recField(chunk, 'block');
			if (block === undefined || own(block, 'type') !== 'tool-call') return undefined;
			return agyMcpRoot(own(block, 'id'));
		}
		return chunkType === 'tool-call-delta' ? agyMcpRoot(own(chunk, 'id')) : undefined;
	}
	return undefined;
}
