// P2-1: fail-closed ACP gate preserves the classified pre-stream failure code/retry hint.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../src/common/types.ts'
import { tryRunAcpAttempt } from '../../src/provider/attempt-acp-gate.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../src/provider/attempt.ts'
import type { AttemptFailure } from '../../src/provider/failure.ts'

function bridgeInput(): AttemptInput {
  const cfg = { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp' }
  return { cfg, transport: 'acp', prompt: 'hello', sessionKey: 'sess-gate', isAux: false, activeModel: 'gemini-4-hydrogen' } as unknown as AttemptInput
}

test('fail-closed gate keeps classified detail code and retry hint from the pre-stream hook', async () => {
  const seen: AttemptFailure[] = []
  let released = 0
  const input = bridgeInput()
  const deps = {
    clearInFlightPrompt() {},
    onAcpPreStreamFailureDetail: (failure: AttemptFailure) => { seen.push(failure) },
    runAcp: async (acpDeps: AttemptDeps) => {
      acpDeps.onAcpPreStreamFailure?.('session/new ECONNRESET')
      acpDeps.onAcpPreStreamFailureDetail?.({ kind: 'error', code: 'NETWORK', message: 'reset', retryAfterMs: 1234 })
      return null
    },
  } as unknown as AttemptDeps
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot
  await assert.rejects(tryRunAcpAttempt(deps, input, input, slot), (err: unknown) => {
    assert.ok(err instanceof LlmError)
    assert.equal(err.code, 'NETWORK')
    assert.equal(err.failure.providerRetryAfterMs, 1234)
    assert.match(err.message, /mcpConfigScope="acp"/)
    return true
  })
  assert.equal(released, 1)
  assert.deepEqual(seen, [{ kind: 'error', code: 'NETWORK', message: 'reset', retryAfterMs: 1234 }])
})

test('fail-closed gate preserves code and retry hint from a thrown LlmError', async () => {
  let released = 0
  const input = bridgeInput()
  const deps = {
    clearInFlightPrompt() {},
    runAcp: async () => { throw new LlmError('upstream reset', 'ECONNRESET', { providerRetryAfterMs: 500 }) },
  } as unknown as AttemptDeps
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot
  await assert.rejects(tryRunAcpAttempt(deps, input, input, slot), (err: unknown) => {
    assert.ok(err instanceof LlmError)
    assert.equal(err.code, 'ECONNRESET')
    assert.equal(err.failure.providerRetryAfterMs, 500)
    assert.match(err.message, /upstream reset/)
    assert.match(err.message, /mcpConfigScope="acp"/)
    return true
  })
  assert.equal(released, 1)
})

test('non-bridge scope still allows a null ACP result to fall through to CLI', async () => {
  const cfg = { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'global' }
  const input = { cfg, transport: 'acp', prompt: 'hello', sessionKey: 'sess-gate', isAux: false, activeModel: 'gemini-4-hydrogen' } as unknown as AttemptInput
  let released = 0
  const deps = { clearInFlightPrompt() {}, runAcp: async () => null } as unknown as AttemptDeps
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot
  assert.equal(await tryRunAcpAttempt(deps, input, input, slot), null)
  assert.equal(released, 0)
})

test('fail-closed gate preserves the classified message when only the detail hook fires', async () => {
  let released = 0
  const input = bridgeInput()
  const deps = {
    clearInFlightPrompt() {},
    runAcp: async (acpDeps: AttemptDeps) => {
      acpDeps.onAcpPreStreamFailureDetail?.({ kind: 'error', code: 'NETWORK', message: 'socket disconnected', retryAfterMs: 1234 })
      return null
    },
  } as unknown as AttemptDeps
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot
  await assert.rejects(tryRunAcpAttempt(deps, input, input, slot), (err: unknown) => {
    assert.ok(err instanceof LlmError)
    assert.equal(err.code, 'NETWORK')
    assert.equal(err.failure.providerRetryAfterMs, 1234)
    assert.match(err.message, /socket disconnected/)
    return true
  })
  assert.equal(released, 1)
})
