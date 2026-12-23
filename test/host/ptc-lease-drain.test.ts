import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeSteps, holdAndDrainBridgeLease } from '../../src/host/bridge-steps.ts'
import { runSerializedPtc } from '../../src/host/mcp-ptc.ts'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const never = new Promise<void>(() => undefined)

function fakeLease(overrides: Partial<{
  hold: (until: Promise<void>) => void
  drain: (timeoutMs?: number) => Promise<void>
}> = {}) {
  const calls: string[] = []
  const lease = {
    serverName: 'dsh-tools-test',
    bind: () => 'token',
    resume: () => undefined,
    close: () => true,
    hold: (until: Promise<void>) => {
      calls.push('hold')
      void until
      overrides.hold?.(until)
    },
    ...(overrides.drain
      ? { drain: (timeoutMs?: number) => { calls.push(`drain:${timeoutMs}`); return overrides.drain!(timeoutMs) } }
      : {}),
  }
  return { lease, calls }
}

test('code mode holds the lease and waits for drain(30_000) before resolving', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { lease, calls } = fakeLease({ drain: async () => { await gate } })
  let settled = false
  const pending = holdAndDrainBridgeLease(lease, never, true).then(() => { settled = true })
  await flush()
  assert.deepEqual(calls, ['hold', 'drain:30000'])
  assert.equal(settled, false, 'must not resolve while the PTC drain is still running')
  release()
  await pending
  assert.equal(settled, true)
})

test('non-code mode holds the lease but does not drain', async () => {
  let drainCalls = 0
  const { lease, calls } = fakeLease({ drain: async () => { drainCalls += 1 } })
  await holdAndDrainBridgeLease(lease, never, false, undefined)
  assert.equal(drainCalls, 0, 'drain must only run in code mode')
  assert.deepEqual(calls, ['hold'])
})

test('code mode abort during drain resolves immediately without waiting for the timeout or unhandled rejection', async () => {
  const controller = new AbortController()
  let rejectDrain!: (err: Error) => void
  const drainGate = new Promise<void>((_resolve, reject) => { rejectDrain = reject })
  const { lease, calls } = fakeLease({ drain: () => drainGate })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const started = Date.now()
    const pending = holdAndDrainBridgeLease(lease, never, true, controller.signal)
    await flush()
    assert.deepEqual(calls, ['hold', 'drain:30000'])
    controller.abort(new Error('user stopped'))
    await pending
    assert.ok(Date.now() - started < 1_000, 'abort must break the wait instead of hanging 30s')
    rejectDrain(new Error('late drain failure'))
    await flush()
    await flush()
    assert.deepEqual(unhandled, [], 'a late drain rejection after abort must not go unhandled')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('BridgeSteps lease drain forwards timeoutMs and defaults to 3000', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-drain' } }
  const turnAbort = new AbortController()
  steps.capture({ agent, signal: turnAbort.signal, toolStep: { declarations: [] } } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: [] })!
  assert.ok(lease.drain, 'lease must expose drain')

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const running = runSerializedPtc(agent, new AbortController().signal, async () => { await gate })

  const shortStart = Date.now()
  await lease.drain(40)
  const shortElapsed = Date.now() - shortStart
  assert.ok(shortElapsed < 1_000, 'explicit timeout must bound the drain: ' + shortElapsed)

  let defaultDone = false
  const defaultDrain = lease.drain().then(() => { defaultDone = true })
  await flush()
  assert.equal(defaultDone, false, 'default drain must wait while the PTC queue is busy')
  release()
  await running
  await defaultDrain
  assert.equal(defaultDone, true)
})
