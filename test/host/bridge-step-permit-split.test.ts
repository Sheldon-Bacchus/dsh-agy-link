// Regression tests for splitting the cross-step AGY run lease from the
// per-step execution permit: closing/handing off a step pauses NEW dispatches
// at once while the held run lease (route token, turn signal) stays alive.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeSteps, isStepDispatchOpen } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { registryGap, resolveStepSchemas, type PtcToolsServiceView } from '../../src/host/mcp-ptc.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const toolStepOf = (names: string[]) => ({
  declarations: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

test('a closed step pauses new /call dispatch while the held AGY run lease stays alive', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-pause' } }
  const turn = new AbortController()
  const names = ['mcp__github__list_commits']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turn.signal, toolStep: toolStepOf(names) } as never)

  const executed: unknown[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    callRebindWaitMs: 2_000,
    resolveStep: (token) => steps.resolveDispatch(token),
    tools: () => ({
      schemas: () => schemas,
      execute: async ({ calls, toolStep }) => {
        executed.push(toolStep)
        return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'commits-ok' }] } }] }
      },
    }),
  })
  let finish: (() => void) | undefined
  let lease2: ReturnType<BridgeSteps['enter']>
  t.after(async () => { finish?.(); lease2?.close(); await bridge.close() })
  const onChange = (route?: string) => bridge.noteToolsChanged(route)

  const lease1 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  const token = lease1.bind('acct')
  const step1 = steps.resolve(token)!
  lease1.hold(new Promise<void>((resolve) => { finish = resolve }))
  assert.equal(lease1.close(), false, 'a held lease defers its release')

  // The held route keeps the cross-step AGY run lease: route + step signal stay alive.
  assert.equal(steps.resolve(token), step1, 'a held route must keep its run lease')
  assert.equal(step1.signal.aborted, false, 'closing the step must not abort the AGY run')
  assert.equal(steps.resolveDispatch(token), undefined, 'a closed step must not admit new dispatches')

  const response = fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: names[0], arguments: {} }),
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(executed.length, 0, 'a call on a closed step must pause, not dispatch on the old step')

  lease2 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  assert.equal(lease2.bind('acct'), token, 'the continuation keeps the AGY route token')
  const step2 = steps.resolveDispatch(token)!
  assert.notEqual(step2, step1)
  assert.equal(step1.signal.aborted, false, 'a clean handoff still lets in-flight work finish')

  const res = await response
  assert.equal(res.status, 200)
  assert.equal(((await res.json()) as { text?: string }).text, 'commits-ok')
  assert.equal(executed.length, 1)
  assert.equal(executed[0], step2.toolStep, 'the call must run on the new open step')
})

test('a queued PTC call re-verifies its step permit when dequeued', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-ptc-queue' } }
  const turn = new AbortController()
  const names = ['read']
  const schemas = [schema('run_code')]
  steps.capture({ agent, signal: turn.signal, toolStep: toolStepOf(names) } as never)

  const executed: unknown[] = []
  const firstStarted = deferred()
  const releaseFirst = deferred()
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    callRebindWaitMs: 2_000,
    resolveStep: (token) => steps.resolveDispatch(token),
    tools: () => ({
      // Legacy 0.2.2 PTC surface: a collapsed `[run_code]` step unfolds through
      // the schema reader and the step's admitted tool set.
      schemas: () => [schema('run_code'), schema('read')],
      execute: async ({ calls, toolStep }) => {
        executed.push(toolStep)
        if (executed.length === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'read-ok' }] } }] }
      },
    }),
  })
  let finish: (() => void) | undefined
  let lease2: ReturnType<BridgeSteps['enter']>
  t.after(async () => { releaseFirst.resolve(); finish?.(); lease2?.close(); await bridge.close() })
  const onChange = (route?: string) => bridge.noteToolsChanged(route)
  const call = (name: string) => fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: name, arguments: {} }),
  })

  const lease1 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  const token = lease1.bind('acct')
  const step1 = steps.resolveDispatch(token)!
  const first = call('read')
  await firstStarted.promise
  const queued = call('read')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(executed.length, 1, 'the second PTC call queues behind the active one')

  // Close step 1 while the second call waits in the PTC queue.
  lease1.hold(new Promise<void>((resolve) => { finish = resolve }))
  assert.equal(lease1.close(), false)
  assert.equal(steps.resolve(token), step1, 'the run lease stays alive while the call drains')
  releaseFirst.resolve()
  assert.equal((await first).status, 200, 'the active call finishes on its own step')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(executed.length, 1, 'the dequeued call must pause, not run on the closed step')

  lease2 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  assert.equal(lease2.bind('acct'), token)
  const step2 = steps.resolveDispatch(token)!
  assert.notEqual(step2, step1)
  const queuedRes = await queued
  assert.equal(queuedRes.status, 200)
  assert.equal(executed.length, 2)
  assert.equal(executed[1], step2.toolStep, 'the queued call must run on the new open step')
  assert.equal(step1.signal.aborted, false)
})

test('a queued PTC call on a closed step fails closed with 403 when no permitted step opens', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-ptc-timeout' } }
  const turn = new AbortController()
  const names = ['read']
  const schemas = [schema('run_code')]
  steps.capture({ agent, signal: turn.signal, toolStep: toolStepOf(names) } as never)

  const executed: unknown[] = []
  const firstStarted = deferred()
  const releaseFirst = deferred()
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    callRebindWaitMs: 120,
    resolveStep: (token) => steps.resolveDispatch(token),
    tools: () => ({
      schemas: () => [schema('run_code'), schema('read')],
      execute: async ({ calls }) => {
        executed.push(true)
        if (executed.length === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'read-ok' }] } }] }
      },
    }),
  })
  const finish: Array<() => void> = []
  t.after(async () => { releaseFirst.resolve(); for (const done of finish) done(); await bridge.close() })
  const call = () => fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: 'read', arguments: {} }),
  })

  const lease1 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas })!
  const token = lease1.bind('acct')
  const first = call()
  await firstStarted.promise
  const queued = call()
  await new Promise((resolve) => setTimeout(resolve, 100))
  lease1.hold(new Promise<void>((resolve) => { finish.push(resolve) }))
  assert.equal(lease1.close(), false)
  releaseFirst.resolve()
  assert.equal((await first).status, 200)

  const queuedRes = await queued
  assert.equal(queuedRes.status, 403)
  assert.deepEqual(await queuedRes.json(), { error: 'tool unavailable for this session step' })
  assert.equal(executed.length, 1, 'no call may execute on a closed step')
})

test('a new step without a formally registered native PTC root fails closed until a root declares it', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-root' } }
  const turn = new AbortController()
  const names = ['read']
  const schemas = [schema('run_code')]
  const rootTool = schema('run_code')
  const readTool = schema('read')
  let declared: object | undefined
  const root = {
    declaredBy: (toolStep: object) => toolStep === declared,
    bindings: (scope?: unknown, toolStep?: object) => (toolStep === undefined ? [rootTool, readTool] : [rootTool, readTool]),
  }
  const ptc: PtcToolsServiceView & { execute: (input: { calls: Array<{ id: string }>; toolStep?: unknown }) => Promise<unknown> } = {
    selectBaseRoot: (scope?: unknown) => { assert.equal(scope, agent); return root },
    execute: async ({ calls, toolStep }) => {
      executed.push(toolStep)
      return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'read-ok' }] } }] }
    },
  }
  const executed: unknown[] = []
  const ts1 = toolStepOf(names)
  declared = ts1
  steps.capture({ agent, signal: turn.signal, toolStep: ts1 } as never)
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    callRebindWaitMs: 2_000,
    resolveStep: (token) => steps.resolveDispatch(token),
    tools: () => ptc as never,
  })
  let finish: (() => void) | undefined
  let lease: ReturnType<BridgeSteps['enter']> | undefined
  t.after(async () => { finish?.(); lease?.close(); await bridge.close() })
  const onChange = (route?: string) => bridge.noteToolsChanged(route)
  const call = (token: string) => fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: 'read', arguments: {} }),
  })

  lease = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  const token = lease.bind('acct')
  const step1 = steps.resolveDispatch(token)!
  assert.equal(registryGap(step1, ptc, 'read'), false)
  lease.hold(new Promise<void>((resolve) => { finish = resolve }))
  assert.equal(lease.close(), false)

  const pending = call(token)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(executed.length, 0)

  // The next step opens, but the PTC root does not declare its toolStep: no
  // formally registered native root, so the paused call must fail closed.
  const ts2 = toolStepOf(names)
  steps.capture({ agent, signal: turn.signal, toolStep: ts2 } as never)
  lease = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  assert.equal(lease.bind('acct'), token)
  const step2 = steps.resolveDispatch(token)!
  assert.notEqual(step2, step1)
  const refused = await pending
  assert.equal(refused.status, 403)
  assert.match(await refused.text(), /tool unavailable for this session step/)
  assert.equal(executed.length, 0, 'a step without a registered native PTC root must never execute')
  assert.equal(registryGap(step2, ptc, 'read'), true)
  assert.deepEqual(resolveStepSchemas(step2, ptc), [])

  // A later step whose root formally declares its toolStep proceeds.
  const ts3 = toolStepOf(names)
  declared = ts3
  steps.capture({ agent, signal: turn.signal, toolStep: ts3 } as never)
  lease = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas }, undefined, onChange)!
  assert.equal(lease.bind('acct'), token)
  const step3 = steps.resolveDispatch(token)!
  const ok = await call(token)
  assert.equal(ok.status, 200)
  assert.equal(executed.length, 1)
  assert.equal(executed[0], step3.toolStep, 'only the root-declared step dispatches')
})

test('an old closed step stays rejected even when the new step has the same admitted tools', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-handoff-same' } }
  const turn = new AbortController()
  const names = ['mcp__github__list_commits']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turn.signal, toolStep: toolStepOf(names) } as never)
  const lease1 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas })!
  const token = lease1.bind('acct')
  const step1 = steps.resolve(token)!
  lease1.hold(new Promise<void>(() => {}))
  assert.equal(lease1.close(), false)
  assert.equal(isStepDispatchOpen(step1), false, 'close() pauses the old step immediately')
  assert.equal(steps.resolveDispatch(token), undefined)

  // The new assembly has the same admitted names, so the old step's signal is
  // deliberately NOT aborted (in-flight calls survive), but its permit must
  // not reopen and it must not be returned as the dispatch step.
  steps.capture({ agent, signal: turn.signal, toolStep: toolStepOf(names) } as never)
  const lease2 = steps.enter(agent, { signal: turn.signal, sessionId: agent.session.id, tools: schemas })!
  assert.equal(steps.resolve(token), step1, 'the run lease still resolves before the new step binds')
  assert.equal(steps.resolveDispatch(token), undefined, 'the handed-off old step admits no dispatch')
  assert.equal(isStepDispatchOpen(step1), false)

  assert.equal(lease2.bind('acct'), token)
  const step2 = steps.resolveDispatch(token)!
  assert.notEqual(step2, step1)
  assert.equal(steps.resolve(token), step2)
  assert.equal(step1.signal.aborted, false, 'a clean same-tools handoff keeps in-flight calls alive')
  assert.equal(isStepDispatchOpen(step1), false, 'the old step never reopens')
  assert.equal(isStepDispatchOpen(step2), true)
})

test('a queued PTC call from an aborted turn never runs on the next turn of the same account', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'permit-turn-pin' } }
  const turn1 = new AbortController()
  const turn2 = new AbortController()
  const names = ['read']
  const schemas = [schema('run_code')]
  steps.capture({ agent, signal: turn1.signal, toolStep: toolStepOf(names) } as never)

  const executed: string[] = []
  const firstStarted = deferred()
  const releaseFirst = deferred()
  let currentTurn = 'turn1'
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    callRebindWaitMs: 300,
    resolveStep: (token) => steps.resolveDispatch(token),
    tools: () => ({
      schemas: () => [schema('run_code'), schema('read')],
      execute: async ({ calls }) => {
        executed.push(currentTurn)
        if (executed.length === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'read-ok' }] } }] }
      },
    }),
  })
  let lease2: ReturnType<BridgeSteps['enter']>
  t.after(async () => { releaseFirst.resolve(); lease2?.close(); await bridge.close() })
  const onChange = (route?: string) => bridge.noteToolsChanged(route)
  const call = (token: string) => fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: 'read', arguments: {} }),
  })

  const lease1 = steps.enter(agent, { signal: turn1.signal, sessionId: agent.session.id, tools: schemas, pinTurn: true }, undefined, onChange)!
  const token1 = lease1.bind('acct')
  const first = call(token1)
  await firstStarted.promise
  const queued = call(token1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(executed.length, 1, 'the second call queues behind the active one')

  // The old turn aborts and the same agent/account opens a new turn.
  turn1.abort(new Error('user stopped'))
  releaseFirst.resolve()
  await first
  await new Promise((resolve) => setTimeout(resolve, 50))
  currentTurn = 'turn2'
  steps.capture({ agent, signal: turn2.signal, toolStep: toolStepOf(names) } as never)
  lease2 = steps.enter(agent, { signal: turn2.signal, sessionId: agent.session.id, tools: schemas, pinTurn: true }, undefined, onChange)!
  const token2 = lease2.bind('acct')

  assert.notEqual(token2, token1, 'a new turn must mint its own route token for a bare (non-ACP) route')
  assert.equal(steps.resolveDispatch(token2), steps.resolve(token2), 'the new turn exposes its own open step')
  const queuedRes = await queued
  assert.equal(queuedRes.status, 403)
  assert.deepEqual(await queuedRes.json(), { error: 'tool unavailable for this session step' })
  assert.deepEqual(executed, ['turn1'], 'the queued old-turn call must never run on the new turn')
})
