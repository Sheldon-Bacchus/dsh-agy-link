import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import { act, mount, registerDomHooks } from '../helpers/client-dom-harness.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
	extractTurnPtcCalls,
	installPtcTraceTail,
	isWindowPtcDispatchEntry,
	loadPtcTrace,
	PTC_TRACE_STYLE_ID,
	PtcTraceTail,
} from '../../src/client/ptc-trace.ts'

registerDomHooks()

const ROOT = 'agy-mcp-785d699f-0000-4000-8000-123456789abc'

function start(seq: number, time: number, data: Record<string, unknown>): Record<string, unknown> {
	return { type: 'tool/ptc-dispatch-start', seq, time, data: { rootCallId: ROOT, ...data } }
}

function end(seq: number, time: number, data: Record<string, unknown>): Record<string, unknown> {
	return { type: 'tool/ptc-dispatch', seq, time, data: { rootCallId: ROOT, ...data } }
}

function sessionCtx(entries: unknown[], throws = false): Record<string, unknown> {
	return {
		sessions: {
			binding(sessionId: string) {
				if (throws) throw new Error('no permission')
				if (sessionId !== 's1') return undefined
				return { eventSource: { getSnapshot: () => ({ entries }) } }
			},
		},
	}
}

interface ControlledSource {
	ctx: Record<string, unknown>
	source: {
		getSnapshot(): unknown
		subscribe(listener: () => void): () => void
	}
	bindingCalls(): number
	subscribeCalls(): number
	unsubscribeCalls(): number
	publish(kind: string, nextEntries: unknown[], changeEntries?: unknown[], revision?: number): void
	setEntries(nextEntries: unknown[], revision?: number): void
}

function controlledSource(initialEntries: unknown[] = []): ControlledSource {
	let entries = initialEntries
	let revision = 0
	let change: Record<string, unknown> = { kind: 'replace', entries }
	let bindingCount = 0
	let subscribeCount = 0
	let unsubscribeCount = 0
	const listeners = new Set<() => void>()
	const source = {
		getSnapshot() {
			return { entries, revision, hasMore: false, change }
		},
		subscribe(listener: () => void) {
			subscribeCount++
			listeners.add(listener)
			return () => {
				unsubscribeCount++
				listeners.delete(listener)
			}
		},
	}
	const ctx = {
		sessions: {
			binding(sessionId: string) {
				bindingCount++
				return sessionId === 's1' ? { eventSource: source } : undefined
			},
		},
	}
	const notify = (): void => {
		for (const listener of [...listeners]) listener()
	}
	return {
		ctx,
		source,
		bindingCalls: () => bindingCount,
		subscribeCalls: () => subscribeCount,
		unsubscribeCalls: () => unsubscribeCount,
		publish(kind, nextEntries, changeEntries, nextRevision) {
			entries = nextEntries
			revision = nextRevision ?? revision + 1
			change = { kind, entries: changeEntries ?? entries }
			notify()
		},
		setEntries(nextEntries, nextRevision) {
			entries = nextEntries
			revision = nextRevision ?? revision + 1
		},
	}
}

test('extracts only agy-mcp PTC calls inside the inclusive turn window and merges by subCallId', () => {
	const entries = [
		// seq 1: outside the window, must be ignored even though it matches.
		start(1, 100, { subCallId: 'old:ptc:0', name: 'read', arguments: { file_path: 'C:/old/old.ts' } }),
		start(10, 1_000, { subCallId: 'call:ptc:1', name: 'read', arguments: { file_path: 'C:/Users/ldc/project/src/app.ts' } }),
		start(11, 1_010, { subCallId: 'call:ptc:2', name: 'grep', arguments: { pattern: 'turnTail', path: '/home/ldc/project/src/client/index.ts' } }),
		{ type: 'tool/ptc-dispatch-start', seq: 12, time: 1_020, data: { rootCallId: 'plain-mcp-1', subCallId: 'x:ptc:1', name: 'read', arguments: { file_path: 'C:/nope/x.ts' } } },
		{ type: 'tool/ptc-dispatch-start', seq: 12, time: 1_020, data: { rootCallId: 'other-mcp', subCallId: 'x:ptc:2', name: 'read', arguments: { file_path: 'C:/ok/y.ts' } } },
		end(20, 1_250, {
			subCallId: 'call:ptc:1',
			name: 'read',
			arguments: { file_path: 'C:/Users/ldc/project/src/app.ts' },
			isError: false,
			content: [{ type: 'text', text: 'FILE_CONTENT_SECRET' }],
		}),
		end(21, 1_040, { subCallId: 'call:ptc:2', name: 'grep', arguments: { pattern: 'turnTail', path: '/home/ldc/project/src/client/index.ts' } }),
		start(22, 1_100, { subCallId: 'call:ptc:3', name: 'pwsh', arguments: { command: 'Get-ChildItem C:/secret | Out-File x', description: 'run tests on parser' } }),
		start(23, 1_110, { subCallId: 'call:ptc:4', name: 'read', arguments: { file_path: 'C:/Users/ldc/project/src/broken.ts' } }),
		// end wrapper row: entries may be event windows
		{ type: 'event', event: end(24, 1_160, { subCallId: 'call:ptc:3', name: 'pwsh', arguments: { command: 'Get-ChildItem C:/secret | Out-File x' } }) },
		end(25, 1_130, { subCallId: 'call:ptc:4', name: 'read', isError: true, error: { name: 'FsError', code: 'FS_NOT_FOUND' } }),
		// seq 30: outside the window end.
		end(30, 9_999, { subCallId: 'future:ptc:1', name: 'read' }),
	]
	const calls = extractTurnPtcCalls(entries, 10, 25)
	assert.equal(calls.length, 4)
	assert.deepEqual(
		calls.map((call) => [call.name, call.status, call.target, call.durationMs, call.errorCode]),
		[
			['read', 'ok', 'app.ts', 250, undefined],
			['grep', 'ok', 'index.ts', 30, undefined],
			['pwsh', 'ok', undefined, 60, undefined],
			['read', 'error', 'broken.ts', 20, 'FS_NOT_FOUND'],
		],
	)
	assert.equal(calls[0]?.openPath, 'C:/Users/ldc/project/src/app.ts')
	assert.equal(calls[1]?.openPath, undefined)
	assert.equal(calls[2]?.openPath, undefined)
	assert.equal(calls[3]?.openPath, 'C:/Users/ldc/project/src/broken.ts')
})

test('shell command, content, output, tokens, hashes, ports and unknown args never leak', () => {
	const command = 'curl https://user:pass@example.test/x?token=sk-live-1234567890abcdefgh'
	const entries = [
		start(1, 10, {
			subCallId: 's:ptc:1',
			name: 'pwsh',
			arguments: {
				command,
				description: 'check gho_abc1234567890 leaked in https://example.test:8443 and sk-1234567890abcdefghij',
				secret: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
			},
			rootCallId: ROOT,
		}),
		start(2, 20, {
			subCallId: 's:ptc:2',
			name: 'read',
			arguments: {
				file_path: 'C:/Users/ldc/project/src/secret.ts',
				content: 'CONTENT_SECRET_LINE',
				password: 'hunter2',
				output: 'OUTPUT_SECRET_LINE',
				sessionHash: '41b5ef148d2a9c0d4a1a8e5db7d5f9b2',
				env: { API_KEY: 'gho_0123456789abcdef' },
			},
		}),
		start(3, 30, {
			subCallId: 's:ptc:3',
			name: 'grep',
			arguments: { pattern: 'Bearer abcdefghijklmnop sk-abcdefghijklmnopqrstuvwxyz 41b5ef148d2a9c0d4a1a8e5db7d5f9b2' },
		}),
		start(4, 40, {
			subCallId: 's:ptc:4',
			name: 'unknown_tool',
			arguments: { secret: 'UNKNOWN_SECRET', content: 'CONTENT_SECRET_LINE', output: 'OUTPUT_SECRET_LINE' },
		}),
		start(5, 50, { subCallId: 's:ptc:5', name: 'bad\ntool name sk-1234567890abcdefghijkl', arguments: {} }),
		end(6, 60, {
			subCallId: 's:ptc:6',
			name: 'read',
			isError: true,
			error: { name: 'Bad', code: 'FS_NOT_FOUND; DROP TABLE users -- ' + 'x'.repeat(80) },
		}),
		end(7, 70, {
			subCallId: 's:ptc:7',
			name: 'read',
			arguments: { file_path: 'C:/Users/ldc/project/src/victim.ts' },
			content: [{ type: 'text', text: 'CONTENT_SECRET_LINE' }],
			isError: false,
		}),
		{ type: 'text/delta', seq: 8, time: 80, data: { text: 'CONTENT_SECRET_LINE' } },
	]
	const calls = extractTurnPtcCalls(entries, 1, 8)
	const serialized = JSON.stringify(calls)
	for (const secret of [
		command,
		'CONTENT_SECRET_LINE',
		'OUTPUT_SECRET_LINE',
		'UNKNOWN_SECRET',
		'hunter2',
		'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
		'gho_0123456789abcdef',
		'gho_abc1234567890',
		'sk-1234567890abcdefghij',
		'41b5ef148d2a9c0d4a1a8e5db7d5f9b2',
		'example.test',
		':8443',
	]) {
		assert.ok(!serialized.includes(secret), `leaked ${secret}: ${serialized}`)
	}
	assert.equal(calls[0]?.name, 'pwsh')
	assert.equal(calls[0]?.target, undefined)
	assert.equal(calls[1]?.target, 'secret.ts')
	assert.equal(calls[2]?.target, undefined)
	assert.equal(calls[3]?.target, undefined)
	assert.equal(calls[3]?.status, 'running')
	assert.match(calls[4]?.name ?? '', /^[A-Za-z0-9_.:/-]+$/)
	assert.ok((calls[4]?.name.length ?? 0) <= 48)
	assert.equal(calls[5]?.status, 'error')
	assert.ok(calls[5]?.errorCode !== undefined && calls[5].errorCode.length <= 40)
	assert.match(calls[5]?.errorCode ?? '', /^[A-Za-z0-9_.-]+$/)
	assert.equal(calls[6]?.status, 'ok')
	assert.equal(calls[6]?.target, 'victim.ts')
})

test('per-tool whitelist rejects URLs, credentials, commands and unsafe path shapes', () => {
	const entries = [
		start(1, 1, { subCallId: 'w:1', name: 'read', arguments: { file_path: 'https://example.invalid/dir/a?token=hunter2' } }),
		start(2, 2, { subCallId: 'w:2', name: 'read', arguments: { file_path: 'C:/a.txt' } }),
		start(3, 3, { subCallId: 'w:3', name: 'read', arguments: { file_path: 'C:/repo/../outside/a.txt' } }),
		start(4, 4, { subCallId: 'w:4', name: 'read', arguments: { file_path: 'C:/repo/src/app.ts' } }),
		start(5, 5, { subCallId: 'w:5', name: 'read', arguments: { file_path: 'src/app.ts' } }),
		start(6, 6, { subCallId: 'w:6', name: 'read', arguments: { file_path: '/Users/ldc/project/src/app.ts' } }),
		start(7, 7, { subCallId: 'w:7', name: 'read', arguments: { file_path: '/\\server/share/a.txt' } }),
		start(8, 8, { subCallId: 'w:8', name: 'read', arguments: { file_path: '//server/share/a.txt' } }),
		start(9, 9, { subCallId: 'w:9', name: 'read', arguments: { file_path: '\\\\?\\C:\\a.txt' } }),
		start(10, 10, { subCallId: 'w:10', name: 'read', arguments: { file_path: 'a.txt:stream' } }),
		start(11, 11, { subCallId: 'w:11', name: 'grep', arguments: { pattern: 'password=hunter2' } }),
		start(12, 12, { subCallId: 'w:12', name: 'grep', arguments: { pattern: 'needle', path: 'C:/repo/src' } }),
		start(13, 13, { subCallId: 'w:13', name: 'unknown', arguments: { query: 'password=hunter2' } }),
		start(14, 14, { subCallId: 'w:14', name: 'pwsh', arguments: { description: 'curl --user bob:hunter2', command: 'echo nope' } }),
		start(15, 15, { subCallId: 'w:15', name: 'read', arguments: { file_path: 'C:/repo/token=hunter2' } }),
		start(16, 16, { subCallId: 'w:16', name: 'glob', arguments: { pattern: '**/*.ts', path: 'C:/repo/src/' } }),
		start(17, 17, { subCallId: 'w:17', name: 'read', arguments: { file_path: 'C:/repo/foo?bar' } }),
		start(18, 18, { subCallId: 'w:18', name: 'write', arguments: { file_path: 'C:/repo/../x.txt' } }),
		start(19, 19, { subCallId: 'w:19', name: 'read', arguments: { path: 'C:/repo/b.txt' } }),
		start(20, 20, { subCallId: 'w:20', name: 'read', arguments: { file_path: 'https://bad/x', path: 'C:/repo/good.txt' } }),
		start(21, 21, { subCallId: 'w:21', name: 'read', arguments: { file_path: 'C:/repo --flag/x.ts' } }),
	]
	const calls = extractTurnPtcCalls(entries, 1, 21)
	assert.equal(calls.length, 21)
	assert.deepEqual(
		calls.map((call) => [call.name, call.target, call.openPath]),
		[
			['read', undefined, undefined],
			['read', 'a.txt', 'C:/a.txt'],
			['read', undefined, undefined],
			['read', 'app.ts', 'C:/repo/src/app.ts'],
			['read', 'src/app.ts', undefined],
			['read', 'app.ts', '/Users/ldc/project/src/app.ts'],
			['read', undefined, undefined],
			['read', undefined, undefined],
			['read', undefined, undefined],
			['read', undefined, undefined],
			['grep', undefined, undefined],
			['grep', 'src', undefined],
			['unknown', undefined, undefined],
			['pwsh', undefined, undefined],
			['read', undefined, undefined],
			['glob', 'src', undefined],
			['read', undefined, undefined],
			['write', undefined, undefined],
			['read', 'b.txt', 'C:/repo/b.txt'],
			['read', undefined, undefined],
			['read', undefined, undefined],
		],
	)
	const serialized = JSON.stringify(calls)
	for (const forbidden of ['hunter2', 'outside/a.txt', 'password', '--user', 'stream', 'server/share', 'flag']) {
		assert.ok(!serialized.includes(forbidden), `leaked ${forbidden}: ${serialized}`)
	}
	assert.ok(!calls[1]?.target?.includes('C:/'))
	assert.ok(!calls[5]?.target?.includes('/Users'))
	const blocked = [
		['read', 'API_KEY=hunter2'], ['read', 'access_token=hunter2'], ['read', 'client_secret=hunter2'], ['read', 'DB_PASSWORD=hunter2'],
		['read', 'C:/repo/NUL'], ['read', 'C:/repo/CON.txt'], ['read', 'C:/repo/a\u202etxt.ts'], ['re ad', 'C:/repo/ok.ts'],
	].map(([name, file_path], idx) => start(idx + 1, idx + 1, { subCallId: `b:${idx}`, name, arguments: { file_path } }))
	assert.ok(extractTurnPtcCalls(blocked, 1, 8).every((c) => c.target === undefined && c.openPath === undefined))
})

test('ended turns mark unpaired starts incomplete and window relevance ignores stray events', () => {
	const entries = [
		start(5, 100, { subCallId: 'u:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		start(6, 120, { subCallId: 'u:2', name: 'read', arguments: { file_path: 'C:/repo/b.ts' } }),
		end(7, 130, { subCallId: 'u:2', name: 'read', isError: false }),
	]
	const live = extractTurnPtcCalls(entries, 1, 9)
	assert.deepEqual(live.map((call) => call.status), ['running', 'ok'])
	const ended = extractTurnPtcCalls(entries, 1, 9, true)
	assert.deepEqual(ended.map((call) => call.status), ['incomplete', 'ok'])
	assert.equal(ended[1]?.durationMs, 10)
	assert.equal(loadPtcTrace(sessionCtx(entries), 's1', 1, 9, true)?.calls[0]?.status, 'incomplete')
	assert.equal(loadPtcTrace(sessionCtx(entries), 's1', 1, 9, false)?.calls[0]?.status, 'running')

	assert.equal(isWindowPtcDispatchEntry(start(5, 1, { subCallId: 'i:1', name: 'read' }), 1, 9), true)
	assert.equal(isWindowPtcDispatchEntry(start(10, 1, { subCallId: 'i:2', name: 'read' }), 1, 9), false)
	assert.equal(isWindowPtcDispatchEntry(start(5, 1, { subCallId: 'i:3', name: 'read', rootCallId: 'other' }), 1, 9), false)
	assert.equal(isWindowPtcDispatchEntry({ type: 'text/delta', seq: 5, time: 1, data: { text: 'x' } }, 1, 9), false)
})

test('loadPtcTrace marks missing turn start as partial history and degrades when sessions is absent', () => {
	const entries = [
		start(5, 100, { subCallId: 'p:ptc:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		end(6, 140, { subCallId: 'p:ptc:1', name: 'read' }),
	]
	const ctx = sessionCtx(entries)
	const partial = loadPtcTrace(ctx, 's1', undefined, 6)
	assert.deepEqual(partial?.partial, true)
	assert.equal(partial?.calls.length, 1)
	assert.equal(partial?.calls[0]?.target, 'a.ts')
	assert.equal(partial?.calls[0]?.durationMs, 40)
	assert.equal(loadPtcTrace(ctx, 's1', 1, 6)?.partial, false)
	assert.equal(loadPtcTrace(ctx, 'other-session', 1, 6), null)
	assert.equal(loadPtcTrace(undefined, 's1', 1, 6), null)
	assert.equal(loadPtcTrace({}, 's1', 1, 6), null)
	assert.equal(loadPtcTrace(sessionCtx(entries, true), 's1', 1, 6), null)
	assert.equal(loadPtcTrace(sessionCtx([]), 's1', 1, 6), null)
	// No agy-mcp call in range => null, so the slot occupies no height.
	assert.equal(loadPtcTrace(ctx, 's1', 100, 200), null)
})

test('PtcTraceTail renders a collapsed sanitized summary and nothing without hits', () => {
	const entries = [
		start(10, 1_000, { subCallId: 'r:ptc:1', name: 'read', arguments: { file_path: 'C:/repo/src/app.ts' } }),
		end(11, 1_030, { subCallId: 'r:ptc:1', name: 'read', isError: false }),
		start(12, 2_000, { subCallId: 'r:ptc:2', name: 'pwsh', arguments: { command: 'SECRET_COMMAND_LEAK', description: 'run tests' } }),
		end(13, 2_500, { subCallId: 'r:ptc:2', name: 'pwsh', isError: true, error: { code: 'EXIT_1' } }),
	]
	const ctx = sessionCtx(entries)
	const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
	const markup = renderToStaticMarkup(
		createElement(PtcTraceTail, {
			__ctx: ctx,
			sessionId: 's1',
			turn: { start: { seq: 10 }, end: { seq: 13 } },
			t: (key: string, params?: Record<string, unknown>) =>
				key === 'ptc.traceTitle' ? '工具轨迹'
				: key === 'ptc.summary' ? `${params?.count} 次（${params?.groups}）`
				: key === 'ptc.failed' ? `${params?.count} 失败`
				: key,
		}),
	)
	const summary = '工具轨迹 · 2 次（read×1, pwsh×1） · 1 失败'
	assert.equal(
		markup,
		`<div class="agy-ptc-trace"><button type="button" class="agy-ptc-trigger" aria-expanded="false" aria-label="Expand tool trace: ${summary}"><span class="agy-ptc-caret" aria-hidden="true">▸</span><span class="agy-ptc-summary">${summary}</span></button></div>`,
	)
	assert.ok(!markup.includes('SECRET_COMMAND_LEAK'))
	assert.ok(!markup.includes('C:/repo'))
	assert.equal(
		renderToStaticMarkup(createElement(PtcTraceTail, { __ctx: ctx, sessionId: 'missing', turn: { start: { seq: 1 }, end: { seq: 9 } } })),
		'',
	)
	assert.equal(renderToStaticMarkup(createElement(PtcTraceTail, { sessionId: 's1', turn: { start: { seq: 10 }, end: { seq: 13 } } })), '')
})

test('complete settled turns never subscribe; missing start subscribes, updates on prepend/replace and cleans up', async () => {
	const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
	const settledEntries = [
		start(1, 100, { subCallId: 'c:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		end(2, 140, { subCallId: 'c:1', name: 'read', isError: false }),
	]
	const settled = controlledSource(settledEntries)
	const mountedSettled = await mount(
		createElement(PtcTraceTail, {
			__ctx: settled.ctx,
			sessionId: 's1',
			turn: { start: { seq: 1 }, end: { seq: 2 } },
		}),
	)
	assert.equal(settled.subscribeCalls(), 0)
	assert.equal(settled.unsubscribeCalls(), 0)
	assert.match(mountedSettled.container.textContent ?? '', /read×1/)
	await act(() => mountedSettled.root.unmount())

	const noHits = controlledSource([{ type: 'text/delta', seq: 1, time: 100, data: { text: 'hello' } }])
	const mountedNoHits = await mount(
		createElement(PtcTraceTail, {
			__ctx: noHits.ctx,
			sessionId: 's1',
			turn: { start: { seq: 1 }, end: { seq: 1 } },
		}),
	)
	assert.equal(noHits.subscribeCalls(), 0)
	assert.equal(mountedNoHits.container.textContent, '')
	await act(() => mountedNoHits.root.unmount())

	const partial = controlledSource([])
	const mounted = await mount(
		createElement(PtcTraceTail, {
			__ctx: partial.ctx,
			sessionId: 's1',
			turn: { end: { seq: 20 } },
		}),
	)
	assert.equal(partial.subscribeCalls(), 1)
	assert.equal(partial.unsubscribeCalls(), 0)
	assert.equal(mounted.container.textContent, '')

	const callOne = [
		start(5, 1_000, { subCallId: 'm:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		end(6, 1_040, { subCallId: 'm:1', name: 'read', isError: false }),
	]
	await act(() => partial.publish('prepend', callOne))
	assert.match(mounted.container.textContent ?? '', /read×1/)

	const textDelta = { type: 'text/delta', seq: 7, time: 1_050, data: { text: 'streamed' } }
	const beforeStreaming = partial.bindingCalls()
	await act(() => partial.publish('append', [...callOne, textDelta], [textDelta]))
	assert.equal(partial.bindingCalls(), beforeStreaming)
	assert.match(mounted.container.textContent ?? '', /read×1/)

	const callTwo = start(8, 1_100, { subCallId: 'm:2', name: 'grep', arguments: { pattern: 'secret', path: 'C:/repo/src' } })
	await act(() => partial.publish('append', [...callOne, textDelta, callTwo], [callTwo]))
	assert.match(mounted.container.textContent ?? '', /read×1, grep×1/)

	const replaced = [
		start(10, 2_000, { subCallId: 'm:3', name: 'pwsh', arguments: { command: 'secret' } }),
		end(11, 2_050, { subCallId: 'm:3', name: 'pwsh', isError: false }),
	]
	await act(() => partial.publish('replace', replaced))
	assert.match(mounted.container.textContent ?? '', /pwsh×1/)

	await act(() => mounted.root.unmount())
	assert.equal(partial.unsubscribeCalls(), 1)
})

test('missing start immediate re-read closes the subscribe race', async () => {
	const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
	const entries = [
		start(5, 1_000, { subCallId: 'race:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		end(6, 1_010, { subCallId: 'race:1', name: 'read', isError: false }),
	]
	let current: unknown[] = []
	let revision = 0
	let listeners = 0
	const source = {
		getSnapshot: () => ({ entries: current, revision, hasMore: false, change: { kind: 'replace', entries: current } }),
		subscribe(listener: () => void) {
			listeners++
			// Simulate data arriving between the render read and subscription.
			current = entries
			revision++
			return () => {
				listeners--
			}
		},
	}
	const ctx = { sessions: { binding: (id: string) => (id === 's1' ? { eventSource: source } : undefined) } }
	const mounted = await mount(
		createElement(PtcTraceTail, { __ctx: ctx, sessionId: 's1', turn: { end: { seq: 9 } } }),
	)
	assert.equal(listeners, 1)
	assert.match(mounted.container.textContent ?? '', /read×1/)
	await act(() => mounted.root.unmount())
	assert.equal(listeners, 0)
})

test('expanded rows localize ok/incomplete, hide raw paths and handle async openFile rejection', async () => {
	const entries = [
		start(1, 100, { subCallId: 'x:1', name: 'read', arguments: { file_path: 'C:/repo/secret/app.ts' } }),
		end(2, 140, { subCallId: 'x:1', name: 'read', isError: false }),
		start(3, 200, { subCallId: 'x:2', name: 'grep', arguments: { pattern: 'secret', path: 'C:/repo/src' } }),
	]
	const ctx = sessionCtx(entries)
	const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
	const labels: Record<string, string> = {
		'ptc.statusOk': 'OK-LABEL',
		'ptc.statusIncomplete': 'INCOMPLETE-LABEL',
	}
	let rejected = 0
	let unhandled = false
	const onUnhandled = (): void => {
		unhandled = true
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const mounted = await mount(
			createElement(PtcTraceTail, {
				__ctx: ctx,
				sessionId: 's1',
				turn: { start: { seq: 1 }, end: { seq: 9 } },
				t: (key: string) => labels[key] ?? key,
				openFile: () => {
					rejected++
					return Promise.reject(new Error('open failed'))
				},
			}),
		)
		const trigger = mounted.container.querySelector('.agy-ptc-trigger') as HTMLButtonElement | null
		assert.ok(trigger)
		await act(() => {
			trigger!.click()
		})
		const text = mounted.container.textContent ?? ''
		assert.match(text, /OK-LABEL/)
		assert.match(text, /INCOMPLETE-LABEL/)
		assert.match(text, /app\.ts/)
		assert.match(text, /src/)
		assert.ok(!text.includes('C:/repo'))
		assert.ok(!text.includes('secret'))
		const link = mounted.container.querySelector('.agy-ptc-target--link') as HTMLButtonElement | null
		assert.ok(link)
		await act(async () => {
			link!.click()
			await Promise.resolve()
			await new Promise((resolve) => setImmediate(resolve))
		})
		assert.equal(rejected, 1)
		await act(() => mounted.root.unmount())
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
	assert.equal(unhandled, false)
})

test('installPtcTraceTail registers into the existing turnTail slot and cleans up defensively', () => {
	assert.equal(PTC_TRACE_STYLE_ID, 'dsh-agy-link-ptc-trace-css-v1')
	let registered: Record<string, unknown> | undefined
	let registeredComponent: ((props?: Record<string, unknown>) => unknown) | undefined
	let injectName: string | undefined
	let offCalls = 0
	const entries = [
		start(1, 100, { subCallId: 'i:1', name: 'read', arguments: { file_path: 'C:/repo/a.ts' } }),
		end(2, 140, { subCallId: 'i:1', name: 'read', isError: false }),
	]
	const ctx = {
		...sessionCtx(entries),
		slots: {
			inject(name: string, start: () => void) {
				injectName = name
				start()
			},
			register(opts: Record<string, unknown>, component: (props?: Record<string, unknown>) => unknown) {
				registered = opts
				registeredComponent = component
				return () => {
					offCalls++
				}
			},
		},
	}
	const dispose = installPtcTraceTail(ctx as never, 'agyLink')
	assert.equal(injectName, 'conversation.chat.turnTail')
	assert.equal(registered?.name, 'conversation.chat.turnTail')
	assert.equal(registered?.id, 'agy-ptc-trace')
	assert.equal(registered?.order, 10)
	assert.equal(registered?.locale, 'agyLink')
	assert.equal(typeof registeredComponent, 'function')
	const inject = (registered as Record<string, unknown> | undefined)?.inject as ((sessionId: string) => unknown) | undefined
	assert.deepEqual(inject?.('s1'), { sessionId: 's1' })
	const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
	const markup = renderToStaticMarkup(
		createElement(registeredComponent, { sessionId: 's1', turn: { start: { seq: 1 }, end: { seq: 2 } } }),
	)
	assert.match(markup, /read×1/)
	const style = document.getElementById(PTC_TRACE_STYLE_ID)
	assert.ok(style?.textContent?.includes('--dsw-alias-bg-layer-1'))
	assert.ok(style?.textContent?.includes('--dsw-alias-state-error-primary'))
	assert.ok(style?.textContent?.includes('--dsw-alias-state-success-primary'))
	dispose()
	assert.equal(offCalls, 1)
	assert.equal(document.getElementById(PTC_TRACE_STYLE_ID), null)
	dispose()
	assert.equal(offCalls, 1)

	let warned = false
	const originalWarn = console.warn
	console.warn = () => {
		warned = true
	}
	try {
		const broken = {
			slots: {
				inject() {
					throw new Error('slot unavailable')
				},
				register() {
					throw new Error('unreachable')
				},
			},
		}
		const noop = installPtcTraceTail(broken as never, 'agyLink')
		assert.doesNotThrow(() => noop())
	} finally {
		console.warn = originalWarn
	}
	assert.equal(warned, true)
})
