// P2-1: empty ACP turns that retry on CLI still report their classified failure to the gate.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { settleDispatchedAcpAttempt } from '../../../src/features/acp/settle.ts'
import type { AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import type { AttemptFailure } from '../../../src/provider/failure.ts'

test('empty-ACP CLI retry notifies the pre-stream failure detail hook before retiring', async () => {
  const details: AttemptFailure[] = []
  const events: string[] = []
  const logs: string[] = []
  const settled: AttemptFailure[] = []
  const unregistered: string[] = []
  const retired: Array<[unknown, string]> = []
  const failure: AttemptFailure = { kind: 'error', code: 'NETWORK', message: 'socket closed before output' }
  const rec = { settle: (f: AttemptFailure) => { settled.push(f) } }
  const outcome = await settleDispatchedAcpAttempt({
    pool: { retireProcess: (proc: unknown, reason: string) => { retired.push([proc, reason]) } } as never,
    deps: {
      log: (msg: string) => { logs.push(msg); events.push('log') },
      onAcpPreStreamFailureDetail: (f: AttemptFailure) => { details.push(f); events.push('detail') },
      unregisterActiveRun: (_sessionKey: string, _rec: unknown) => { unregistered.push('rec'); events.push('unregister') },
    } as never,
    input: { sessionKey: 'sess-settle', prompt: 'p' } as unknown as AttemptInput,
    recorder: { stop: () => { events.push('stop') }, rec } as never,
    slot: { releaseOnce() {} } as unknown as AttemptSlot,
    handoff: null,
    proc: {} as never,
    sid: 'sid-1',
    started: 'done',
    promptPromise: Promise.resolve({ failure, empty: true, keyringJitter: false } as never),
  })
  assert.equal(outcome, null)
  assert.deepEqual(details, [failure])
  assert.deepEqual(settled, [failure])
  assert.deepEqual(unregistered, ['rec'])
  assert.deepEqual(retired, [[{}, 'empty-fallback']])
  assert.deepEqual(events, ['log', 'detail', 'stop', 'unregister'])
  assert.equal(logs.length, 1)
  assert.match(logs[0]!, /acp turn produced no output \(NETWORK\)/)
  assert.match(logs[0]!, /if permitted/)
  assert.doesNotMatch(logs[0]!, /retrying over CLI -p/)
})
