import { registerDomHooks } from '../helpers/client-dom-harness.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import {
	createSealedToolArgs,
	foldPtcLiveEvent,
	installPtcLiveNodes,
	PTC_VIRTUAL_ROOT_NAME,
	ptcLiveDefinition,
	type PtcLiveState,
	type SealedToolArgs,
} from '../../src/client/ptc-live.ts'
import { matchAgyPtcDispatchRoot, matchAgyPtcNativeRoot } from '../../src/client/ptc-trace-extract.ts'

registerDomHooks()

const ROOT = 'agy-mcp-785d699f-0000-4000-8000-123456789abc'
const OTHER_ROOT = 'agy-mcp-0000-4000-8000-000000000001'
const SUB_READ = `${ROOT}:ptc:1`
const SUB_GLOB = `${ROOT}:ptc:2`
const SUB_CHILD = `${ROOT}:ptc:3`
const NATIVE_ID = 'call_other_123'

const STEP_OPEN = { kind: 'step', turn: { turn: 2, status: 'open' }, step: { step: 3, status: 'open' } }
const STEP_CLOSED = {
	kind: 'step',
	turn: { turn: 2, status: 'closed', end: { seq: 400, time: 4000 } },
	step: { step: 3, status: 'closed', end: { seq: 300, time: 3000 } },
}
const TURN_CLOSED = { kind: 'turn', turn: { turn: 2, status: 'closed', end: { seq: 400, time: 4000 } } }

function dispatchEv(
	type: 'tool/ptc-dispatch-start' | 'tool/ptc-dispatch',
	seq: number,
	time: number,
	data: Record<string, unknown>,
): Record<string, unknown> {
	return {
		type,
		seq,
		time,
		data: { rootCallId: ROOT, subCallId: SUB_READ, parentCallId: ROOT, ...data },
	}
}

function foldAll(events: readonly unknown[]): PtcLiveState | undefined {
	let state: PtcLiveState | undefined
	for (const event of events) state = foldPtcLiveEvent(state, event)
	return state
}

/** Function-valued sealed args views differ per fold chain; compare their data instead. */
function stateSnapshot(state: PtcLiveState | undefined): unknown {
	if (state === undefined) return undefined
	const byKey: Record<string, unknown> = {}
	for (const [key, entry] of Object.entries(state.byKey)) byKey[key] = { ...entry, args: entry.args.object }
	return { seq: state.seq, rootCallId: state.rootCallId, nativeRoot: state.nativeRoot, order: state.order, byKey }
}

type MatchFn = (event: unknown) => { id: string; role: string } | null
type BuildFn = (context: Record<string, unknown>) => Record<string, unknown> | null

function definition(): { def: Record<string, unknown>; match: Record<string, MatchFn>; build: BuildFn } {
	const def = ptcLiveDefinition()
	return {
		def,
		match: def.match as Record<string, MatchFn>,
		build: def.buildViewNode as BuildFn,
	}
}

function nodeRoot(node: Record<string, unknown> | null): Record<string, unknown> {
	assert.ok(node !== null, 'expected a projected node')
	const data = node.data as { root?: unknown } | undefined
	assert.ok(data !== undefined && typeof data.root === 'object' && data.root !== null, 'expected node.data.root')
	return data.root as Record<string, unknown>
}

function subCallsOf(block: Record<string, unknown>): Array<Record<string, unknown>> {
	return block.subCalls as Array<Record<string, unknown>>
}

test('createSealedToolArgs satisfies the PartialArguments reader contract', () => {
	const args = createSealedToolArgs({ file_path: 'E:/repo/src/app.ts', count: 3 })
	assert.equal(args.isSealed, true)
	assert.equal(args.invalid, false)
	assert.equal(args.closed(), true)
	assert.deepEqual(args.keys(), ['file_path', 'count'])
	assert.equal(args.has('file_path'), true)
	assert.equal(args.complete('file_path'), true)
	assert.equal(args.has('missing'), false)
	assert.equal(args.text('file_path'), 'E:/repo/src/app.ts')
	assert.equal(args.textPrefix('file_path', 7), 'E:/repo')
	assert.equal(args.stringLength('file_path'), 18)
	assert.equal(args.stringExceeds('file_path', 10), true)
	assert.equal(args.stringExceeds('file_path', 20), false)
	assert.equal(args.value('count'), 3)
	assert.equal(args.text('count'), undefined)
	assert.equal(args.settle(), args)
	assert.equal(args.refresh(), false)
	assert.throws(() => args.append())

	const fromJson = createSealedToolArgs('{"command":"ls -la"}')
	assert.equal(fromJson.text('command'), 'ls -la')
	assert.deepEqual(createSealedToolArgs('not-json').object, {})
})

test('matchers only accept agy-mcp- roots and both dispatch phases start a context', () => {
	const { def, match } = definition()
	assert.equal(def.kind, 'agy-ptc-live')
	assert.equal(def.target, 'chat')
	assert.equal((def.publication as (m: unknown) => string)({}), 'immediate')
	assert.deepEqual(match['tool/ptc-dispatch-start']?.(dispatchEv('tool/ptc-dispatch-start', 5, 100, { name: 'read' })), {
		id: ROOT,
		role: 'start',
	})
	// Terminal-only pagination: the end event alone must still open the context.
	assert.deepEqual(match['tool/ptc-dispatch']?.(dispatchEv('tool/ptc-dispatch', 6, 150, { name: 'read' })), {
		id: ROOT,
		role: 'start',
	})
	assert.deepEqual(
		match['tool/ptc-dispatch']?.({ event: dispatchEv('tool/ptc-dispatch', 7, 160, { rootCallId: OTHER_ROOT }) }),
		{ id: OTHER_ROOT, role: 'start' },
	)
	assert.equal(match['tool/ptc-dispatch']?.(dispatchEv('tool/ptc-dispatch', 6, 150, { rootCallId: NATIVE_ID })), null)
	assert.equal(match['tool/ptc-dispatch']?.(dispatchEv('tool/ptc-dispatch', 6, 150, { subCallId: '' })), null)
	assert.equal(match['tool/ptc-dispatch']?.(dispatchEv('tool/ptc-dispatch', 6, 150, { subCallId: 7 })), null)
	assert.equal(match['tool/ptc-dispatch']?.({ type: 'tool/call', seq: 1, data: { callId: ROOT } }), null)
	assert.equal(matchAgyPtcDispatchRoot('tool/ptc-dispatch'), undefined)
})

test('native-root matchers cover tool/call, tool/result and live tool-call chunks', () => {
	const { match } = definition()
	assert.equal(matchAgyPtcNativeRoot({ type: 'tool/call', seq: 1, data: { callId: ROOT } }), ROOT)
	assert.equal(matchAgyPtcNativeRoot({ type: 'tool/call', seq: 1, data: { callId: NATIVE_ID } }), undefined)
	assert.equal(
		matchAgyPtcNativeRoot({ type: 'tool/result', seq: 2, data: { message: { source: { callId: ROOT } } } }),
		ROOT,
	)
	assert.equal(
		matchAgyPtcNativeRoot({
			type: 'assistant/live-chunk',
			seq: 3,
			data: { chunk: { type: 'tool-call-delta', id: ROOT } },
		}),
		ROOT,
	)
	assert.equal(
		matchAgyPtcNativeRoot({
			type: 'assistant/live-chunk',
			seq: 4,
			data: { chunk: { type: 'block-end', block: { type: 'tool-call', id: ROOT } } },
		}),
		ROOT,
	)
	assert.equal(
		matchAgyPtcNativeRoot({
			type: 'assistant/live-chunk',
			seq: 5,
			data: { chunk: { type: 'block-end', block: { type: 'text', id: ROOT } } },
		}),
		undefined,
	)
	assert.deepEqual(match['tool/call']?.({ type: 'tool/call', seq: 1, data: { callId: ROOT } }), {
		id: ROOT,
		role: 'start',
	})
	assert.equal(match['tool/call']?.({ type: 'tool/call', seq: 1, data: { callId: NATIVE_ID } }), null)
	assert.deepEqual(
		match['assistant/live-chunk']?.({
			type: 'assistant/live-chunk',
			seq: 2,
			data: { chunk: { type: 'tool-call-delta', id: ROOT } },
		}),
		{ id: ROOT, role: 'start' },
	)
})

test('same-root sibling calls stay siblings under the virtual root (never nested under the first)', () => {
	const { build } = definition()
	const state = foldAll([
		dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } }),
		dispatchEv('tool/ptc-dispatch-start', 11, 1001, { subCallId: SUB_GLOB, name: 'glob', arguments: { pattern: '**/*.ts' } }),
	])
	const node = build({ key: 'k1', id: ROOT, state, start: { location: STEP_OPEN } })
	assert.equal(node?.key, 'k1')
	assert.equal(node?.kind, 'tool-call')
	assert.equal(node?.id, ROOT)
	assert.equal(node?.target, 'chat')
	assert.equal(node?.anchorSeq, 10)
	assert.equal(node?.visibility, 'visible')

	const root = nodeRoot(node)
	assert.equal(root.phase, 'start')
	assert.equal(root.callId, ROOT)
	assert.equal(root.name, PTC_VIRTUAL_ROOT_NAME)
	assert.equal(root.parentCallId, undefined)
	assert.equal(root.turn, 2)
	assert.equal(root.step, 3)
	assert.equal(root.time, 1000)
	const siblings = subCallsOf(root)
	assert.deepEqual(siblings.map((entry) => entry.callId), [SUB_READ, SUB_GLOB])
	assert.deepEqual(siblings.map((entry) => entry.name), ['read', 'glob'])
	// Both children keep their REAL parent (the bridge root), so neither is a parent of the other.
	for (const sibling of siblings) {
		assert.equal(sibling.parentCallId, ROOT)
		assert.equal(sibling.phase, 'start')
		assert.deepEqual(subCallsOf(sibling), [])
	}
	assert.equal(siblings.some((entry) => subCallsOf(entry).length > 0), false)
	assert.equal((siblings[0]?.args as SealedToolArgs).text('file_path'), 'E:/repo/a.ts')
})

test('nested calls attach under their real parentCallId, not under the root', () => {
	const { build } = definition()
	const state = foldAll([
		dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'run_code', arguments: {} }),
		dispatchEv('tool/ptc-dispatch-start', 11, 1005, {
			subCallId: SUB_CHILD,
			parentCallId: SUB_READ,
			name: 'read',
			arguments: { file_path: 'E:/repo/b.ts' },
		}),
		dispatchEv('tool/ptc-dispatch', 12, 1010, {
			subCallId: SUB_CHILD,
			parentCallId: SUB_READ,
			name: 'read',
			isError: false,
			content: [{ type: 'text', text: 'ok' }],
		}),
	])
	const root = nodeRoot(build({ key: 'k2', id: ROOT, state, start: { location: STEP_OPEN } }))
	const top = subCallsOf(root)
	assert.deepEqual(top.map((entry) => entry.callId), [SUB_READ])
	const nested = subCallsOf(top[0] as Record<string, unknown>)
	assert.deepEqual(nested.map((entry) => entry.callId), [SUB_CHILD])
	assert.equal(nested[0]?.parentCallId, SUB_READ)
	assert.equal(nested[0]?.kind, 'tool-result')
	assert.equal(nested[0]?.phase, undefined)
	assert.deepEqual(nested[0]?.content, [{ type: 'text', text: 'ok' }])
})

test('terminal-only pagination settles the root and children without a start event', () => {
	const { build } = definition()
	const state = foldAll([
		dispatchEv('tool/ptc-dispatch', 40, 2200, {
			name: 'glob',
			arguments: { pattern: '**/*.md' },
			isError: false,
			content: [{ type: 'text', text: '4 files' }],
			meta: { count: 4 },
		}),
	])
	const root = nodeRoot(build({ key: 'k3', id: ROOT, state, start: { location: STEP_CLOSED } }))
	assert.equal(root.kind, 'tool-result')
	assert.equal(root.callId, ROOT)
	assert.equal(root.name, PTC_VIRTUAL_ROOT_NAME)
	assert.equal(root.isError, false)
	assert.deepEqual(root.content, [])
	assert.equal(root.seq, 40)
	assert.equal(root.time, 2200)
	const children = subCallsOf(root)
	assert.equal(children.length, 1)
	const only = children[0] as Record<string, unknown>
	assert.equal(only.kind, 'tool-result')
	assert.equal(only.callId, SUB_READ)
	assert.equal(only.seq, 40)
	assert.equal(only.time, 2200)
	assert.equal(only.isError, false)
	assert.deepEqual(only.call, { name: 'glob', argsRaw: '{"pattern":"**/*.md"}' })
	assert.deepEqual(only.content, [{ type: 'text', text: '4 files' }])
	assert.deepEqual(only.meta, { count: 4 })
	assert.equal((only.args as SealedToolArgs).text('pattern'), '**/*.md')
	// A settled call must not carry the synthetic interrupted marker.
	assert.equal(only.error, undefined)
})

test('closed step or turn turns running dispatches into Interrupted results (no eternal spinner)', () => {
	const { build } = definition()
	const running = foldAll([
		dispatchEv('tool/ptc-dispatch-start', 50, 5000, { name: 'read', arguments: { file_path: 'E:/repo/c.ts' } }),
		dispatchEv('tool/ptc-dispatch-start', 51, 5001, { subCallId: SUB_GLOB, name: 'grep', arguments: { pattern: 'x' } }),
	])
	const openRoot = nodeRoot(build({ key: 'k4', id: ROOT, state: running, start: { location: STEP_OPEN } }))
	assert.equal(openRoot.phase, 'start')
	assert.deepEqual(
		subCallsOf(openRoot).map((entry) => entry.phase),
		['start', 'start'],
	)

	const stepRoot = nodeRoot(build({ key: 'k4', id: ROOT, state: running, start: { location: STEP_CLOSED } }))
	assert.equal(stepRoot.kind, 'tool-result')
	assert.equal(stepRoot.isError, true)
	assert.equal(stepRoot.seq, 300 - 0.8)
	assert.equal(stepRoot.time, 3000)
	assert.deepEqual(stepRoot.error, { name: 'Interrupted', code: 'interrupted' })
	const interrupted = subCallsOf(stepRoot)
	assert.equal(interrupted.length, 2)
	for (const child of interrupted) {
		assert.equal(child.kind, 'tool-result')
		assert.equal(child.isError, true)
		assert.equal(child.seq, 299.2)
		assert.deepEqual(child.error, { name: 'Interrupted', code: 'interrupted' })
		assert.deepEqual(child.content, [])
	}
	assert.equal(interrupted[0]?.callTime, 5000)
	assert.deepEqual(interrupted[0]?.call, { name: 'read', argsRaw: '{"file_path":"E:/repo/c.ts"}' })

	const turnRoot = nodeRoot(build({ key: 'k4', id: ROOT, state: running, start: { location: TURN_CLOSED } }))
	assert.equal(turnRoot.kind, 'tool-result')
	assert.equal(turnRoot.seq, 400 - 0.8)
	assert.equal(turnRoot.time, 4000)

	const settled = foldAll([
		dispatchEv('tool/ptc-dispatch-start', 50, 5000, { name: 'read', arguments: { file_path: 'E:/repo/c.ts' } }),
		dispatchEv('tool/ptc-dispatch', 52, 5100, {
			name: 'read',
			arguments: { file_path: 'E:/repo/c.ts' },
			isError: false,
			content: [],
		}),
	])
	const settledRoot = nodeRoot(build({ key: 'k4', id: ROOT, state: settled, start: { location: STEP_CLOSED } }))
	assert.equal(settledRoot.isError, false)
	assert.equal(settledRoot.seq, 52)
	assert.equal(settledRoot.time, 5100)
})

test('repeated, replayed and out-of-order events are idempotent', () => {
	const start = dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } })
	const end = dispatchEv('tool/ptc-dispatch', 12, 1050, {
		name: 'read',
		isError: false,
		content: [{ type: 'text', text: 'body' }],
	})
	const once = foldAll([start, end])
	const twice = foldAll([start, end, start, end])
	assert.deepEqual(stateSnapshot(twice), stateSnapshot(once))

	const startAfterEnd = foldAll([end, start])
	const startState = startAfterEnd?.byKey[`${ROOT}\u0000${SUB_READ}`]
	assert.equal(startState?.settled, true)
	assert.equal(startState?.seq, 12)
	assert.deepEqual(startState?.content, [{ type: 'text', text: 'body' }])
	assert.equal(startState?.startTime, 1000)

	const staleEnd = dispatchEv('tool/ptc-dispatch', 11, 1010, { name: 'read', isError: true, content: [] })
	const afterStale = foldAll([start, end, staleEnd])
	assert.deepEqual(stateSnapshot(afterStale), stateSnapshot(once))

	const sameSubOtherRoot = dispatchEv('tool/ptc-dispatch-start', 13, 1060, {
		rootCallId: OTHER_ROOT,
		name: 'read',
		arguments: { file_path: 'E:/repo/other.ts' },
	})
	const both = foldAll([start, sameSubOtherRoot])
	assert.equal(both === undefined ? 0 : Object.keys(both.byKey).length, 2)
	assert.equal(both?.byKey[`${ROOT}\u0000${SUB_READ}`]?.rootCallId, ROOT)
	assert.equal(both?.byKey[`${OTHER_ROOT}\u0000${SUB_READ}`]?.rootCallId, OTHER_ROOT)

	const empty = foldPtcLiveEvent(undefined, { type: 'assistant/message', seq: 1, data: {} })
	assert.deepEqual(empty.byKey, {})
})

test('a native root for the same id suppresses our node (no duplicate rendering)', () => {
	const { build } = definition()
	const dispatch = dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } })
	const withCall = foldAll([dispatch, { type: 'tool/call', seq: 9, time: 990, data: { callId: ROOT } }])
	assert.equal(build({ key: 'k5', id: ROOT, state: withCall, start: { location: STEP_OPEN } }), null)

	const withChunk = foldAll([
		dispatch,
		{
			type: 'assistant/live-chunk',
			seq: 9,
			data: { chunk: { type: 'tool-call-delta', id: ROOT } },
		},
	])
	assert.equal(build({ key: 'k5', id: ROOT, state: withChunk, start: { location: STEP_OPEN } }), null)

	const withResult = foldAll([
		dispatch,
		{ type: 'tool/result', seq: 20, data: { message: { source: { callId: ROOT } } } },
	])
	assert.equal(build({ key: 'k5', id: ROOT, state: withResult, start: { location: STEP_OPEN } }), null)

	// A plain run_code without nested dispatches never grows a fabricated tool trace.
	const plainCall = foldAll([{ type: 'tool/call', seq: 9, time: 990, data: { callId: ROOT } }])
	assert.equal(plainCall?.nativeRoot, true)
	assert.equal(build({ key: 'k5', id: ROOT, state: plainCall, start: { location: STEP_OPEN } }), null)

	// Native calls outside the agy-mcp- namespace are never matched or projected.
	const other = foldAll([
		{ type: 'tool/call', seq: 9, time: 990, data: { callId: NATIVE_ID } },
		{ type: 'tool/result', seq: 10, data: { message: { source: { callId: NATIVE_ID } } } },
	])
	assert.deepEqual(other?.byKey, {})
	assert.equal(other?.nativeRoot, false)
	assert.equal(build({ key: 'k5', id: ROOT, state: other, start: { location: STEP_OPEN } }), null)
})

test('buildViewNode returns null without state and falls back to an unresolved location', () => {
	const { build } = definition()
	assert.equal(build({ key: 'k6', id: ROOT }), null)
	const state = foldAll([dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: {} })])
	const node = build({ key: 'k6', id: ROOT, state })
	assert.equal(node?.kind, 'tool-call')
	assert.equal(build({ key: 'k6', id: ROOT, state: foldAll([]) }), null)
})

test('installPtcLiveNodes registers exactly one conversation definition and disposes it', () => {
	const registered: Array<Record<string, unknown>> = []
	let disposed = 0
	const ctx = {
		uiConversation: {
			events: {
				register(def: Record<string, unknown>) {
					registered.push(def)
					return () => {
						disposed++
					}
				},
			},
		},
		slots: {
			inject() {
				throw new Error('must not register a custom chat node slot')
			},
			register() {
				throw new Error('must not register a custom chat node slot')
			},
		},
	}
	const dispose = installPtcLiveNodes(ctx as never)
	assert.equal(registered.length, 1)
	assert.equal(registered[0]?.kind, 'agy-ptc-live')
	assert.equal(registered[0]?.target, 'chat')
	assert.equal(typeof registered[0]?.buildViewNode, 'function')
	dispose()
	assert.equal(disposed, 1)

	// Without a uiConversation service the installer degrades to a no-op disposer.
	const bare = { slots: ctx.slots, get: () => undefined } as never
	const noop = installPtcLiveNodes(bare)
	assert.equal(typeof noop, 'function')
	noop()
})

test('new projection sources stay free of console logging, turn tails and argument digests', () => {
	const live = fs.readFileSync(new URL('../../src/client/ptc-live.ts', import.meta.url), 'utf8')
	const extract = fs.readFileSync(new URL('../../src/client/ptc-trace-extract.ts', import.meta.url), 'utf8')
	for (const source of [live, extract]) {
		assert.equal(/\bconsole\.\w+\s*\(/.test(source), false)
		assert.equal(/turnTail/i.test(source), false)
		assert.equal(/process\.stdout|process\.stderr|logger\./.test(source), false)
	}
	assert.equal(/arguments/.test(extract), false)
	assert.equal(/JSON\.stringify/.test(extract), false)
})

test('a materialized chat node is hidden instead of withdrawn when a native root arrives', () => {
	const { build } = definition()
	const dispatch = dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } })
	const visible = build({ key: 'k7', id: ROOT, state: foldAll([dispatch]), start: { location: STEP_OPEN } })
	assert.equal(visible?.visibility, 'visible')
	const current = new Map<string, Record<string, unknown> | null>([['chat', visible]])
	const nativeCall = foldAll([dispatch, { type: 'tool/call', seq: 9, time: 990, data: { callId: ROOT } }])
	const hidden = build({ key: 'k7', id: ROOT, state: nativeCall, start: { location: STEP_OPEN }, current })
	assert.equal(hidden?.key, visible?.key)
	assert.equal(hidden?.id, ROOT)
	assert.equal(hidden?.kind, 'tool-call')
	assert.equal(hidden?.visibility, 'hidden')
	assert.equal(hidden?.anchorSeq, visible?.anchorSeq)
	assert.deepEqual(hidden?.location, STEP_OPEN)
	assert.deepEqual(hidden?.data, visible?.data)
	assert.equal(build({ key: 'k7', id: ROOT, state: nativeCall, start: { location: STEP_OPEN }, current: new Map([['chat', hidden]]) }), hidden)
	assert.equal(build({ key: 'k7', id: ROOT, state: nativeCall, start: { location: STEP_OPEN } }), null)
	const cleared = build({ key: 'k7', id: ROOT, state: foldAll([]), start: { location: STEP_OPEN }, current })
	assert.equal(cleared?.key, visible?.key)
	assert.equal(cleared?.visibility, 'hidden')
})

test('a settled PTC root inherits isError from any failed child call', () => {
	const { build } = definition()
	const readStart = dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } })
	const readEnd = dispatchEv('tool/ptc-dispatch', 11, 1010, { name: 'read', isError: false, content: [] })
	const clean = nodeRoot(build({ key: 'k8', id: ROOT, state: foldAll([readStart, readEnd]), start: { location: STEP_OPEN } }))
	assert.equal(clean.kind, 'tool-result')
	assert.equal(clean.isError, false)
	const globStart = dispatchEv('tool/ptc-dispatch-start', 12, 1020, { subCallId: SUB_GLOB, name: 'glob', arguments: { pattern: '**/*.ts' } })
	const globEnd = dispatchEv('tool/ptc-dispatch', 13, 1030, { subCallId: SUB_GLOB, name: 'glob', isError: true, content: [] })
	const failed = nodeRoot(build({ key: 'k8', id: ROOT, state: foldAll([readStart, readEnd, globStart, globEnd]), start: { location: STEP_OPEN } }))
	assert.equal(failed.kind, 'tool-result')
	assert.equal(failed.isError, true)
	assert.equal(subCallsOf(failed).length, 2)
	const pending = nodeRoot(build({ key: 'k8', id: ROOT, state: foldAll([readStart, readEnd, globStart]), start: { location: STEP_OPEN } }))
	assert.equal(pending.phase, 'start')
	assert.equal(pending.isError, undefined)
})

interface ConversationAssemblerLike {
	replaceWindow(entries: ReadonlyArray<{ event: unknown }>, hasMore: boolean): void
	activateTarget(target: string): void
	prepend(entries: ReadonlyArray<{ event: unknown }>, hasMore: boolean): void
	append(entry: { event: unknown }): void
	flush(): void
}

interface ConversationLibLike {
	ConversationEventRegistry: new (ctx: unknown) => { register(definition: unknown): () => void }
	ConversationNodeAssembler: new (events: unknown, views: unknown) => ConversationAssemblerLike
}

const STUB_KEYS = 'memo createContext useState useEffect useMemo useRef useCallback useSyncExternalStore forwardRef Fragment Component createElement default z string object number boolean array optional literal enum union record any unknown date null undefined parse safeParse coerce describe refine transform pipe min max length regex email url uuid int positive nonnegative nonempty nullish catch strict strip passthrough extend merge pick omit partial required nullable brand spa lazy function preprocess effects superRefine discriminatedUnion intersection tuple map set promise instanceof nativeEnum bigint symbol never void nan'.split(' ')

function loadConversationLib(): ConversationLibLike | undefined {
	const install = process.env.DSH_INSTALL_DIR
	const candidates = [process.env.DSH_UI_CONVERSATION_CLIENT, install === undefined ? undefined : path.resolve(install, '..', 'dsh-client-ui-conversation', 'lib', 'client.js')]
	const file = candidates.find((candidate): candidate is string => candidate !== undefined && fs.existsSync(candidate))
	if (file === undefined) return undefined
	type Loaded = { factory?: (req: (name: string) => unknown) => Record<string, unknown> }
	let loaded: Loaded | undefined
	let stub: unknown
	const makeStub = (): unknown => {
		if (stub !== undefined) return stub
		stub = new Proxy(function () {}, {
			get: (_target, prop) => (prop === Symbol.toPrimitive ? () => '[stub]' : prop === 'then' ? undefined : makeStub()),
			apply: () => makeStub(),
			construct: () => makeStub() as object,
		})
		return stub
	}
	const makeModule = (): unknown => {
		const base: Record<string, unknown> = Object.create(null)
		for (const key of STUB_KEYS) base[key] = makeStub()
		return new Proxy(base, { get: (target, prop) => (typeof prop === 'string' && prop in target ? target[prop] : prop === 'then' ? undefined : makeStub()), has: () => true })
	}
	const sandbox: Record<string, unknown> = {
		window: { __ModuleLoader__: { load(spec: Loaded) { loaded = spec } } },
		console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, TextEncoder, TextDecoder,
		document: new Proxy({}, { get: () => () => makeStub() }),
		navigator: {}, requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
	}
	sandbox.globalThis = sandbox
	vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: 'dsh-client-ui-conversation.client.js' })
	return loaded?.factory?.(() => makeModule()) as ConversationLibLike | undefined
}

test('real DSH assembler replay prepends a native tool/call and appends a tool/result without withdrawing the card', (t) => {
	const lib = loadConversationLib()
	if (lib === undefined) {
		t.skip('DSH client conversation bundle unavailable (set DSH_INSTALL_DIR); contract assertions above still cover the hide path')
		return
	}
	const replay = (later: (assembler: ConversationAssemblerLike) => void): Array<Record<string, unknown>> => {
		const ctx = { effect(fn: () => (() => void) | void) { const cleanup = fn(); return () => cleanup?.() } }
		const events = new lib.ConversationEventRegistry(ctx)
		events.register(ptcLiveDefinition())
		const snapshots: Array<Record<string, unknown>> = []
		const create = () => ({
			replace: ({ nodes }: { nodes: Array<Record<string, unknown>> }) => { snapshots.push(...nodes); return { nodes } },
			apply: ({ upserts }: { upserts: Array<Record<string, unknown>> }) => { snapshots.push(...upserts); return { upserts } },
		})
		const assembler = new lib.ConversationNodeAssembler(events, { entries: () => [{ target: 'chat', create }] })
		const turnStart = { type: 'turn/start', seq: 1, time: 1, data: { turn: 2 } }
		const stepStart = { type: 'step/start', seq: 2, time: 2, data: { turn: 2, step: 3 } }
		const first = dispatchEv('tool/ptc-dispatch-start', 10, 1000, { name: 'read', arguments: { file_path: 'E:/repo/a.ts' } })
		const second = dispatchEv('tool/ptc-dispatch-start', 11, 1010, { subCallId: SUB_GLOB, name: 'glob', arguments: { pattern: '*.ts' } })
		assembler.replaceWindow([turnStart, stepStart, first, second].map((event) => ({ event })), false)
		assembler.activateTarget('chat')
		assert.equal(snapshots[0]?.visibility, 'visible')
		later(assembler)
		assembler.flush()
		return snapshots
	}
	const prepended = replay((assembler) => assembler.prepend([{ event: { type: 'tool/call', seq: 5, time: 5, data: { callId: ROOT } } }], false))
	assert.equal(prepended[prepended.length - 1]?.visibility, 'hidden')
	assert.equal(prepended[prepended.length - 1]?.key, prepended[0]?.key)
	const appended = replay((assembler) => assembler.append({ event: { type: 'tool/result', seq: 20, time: 20, data: { message: { source: { callId: ROOT } } } } }))
	assert.equal(appended[appended.length - 1]?.visibility, 'hidden')
	assert.equal(appended[appended.length - 1]?.key, appended[0]?.key)
})
