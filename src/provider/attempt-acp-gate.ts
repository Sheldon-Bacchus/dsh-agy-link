// Pre-CLI ACP dispatch & fail-closed bridge fallback guard for one attempt.
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err } from '../common/types.ts'
import {
  orchestratorSettingsCoveredByAcp,
  resolveEffectiveAgySettings,
  type AttemptDeps,
  type AttemptInput,
  type AttemptSlot,
} from './attempt.ts'
import { acpFallbackBlockDetail } from './attempt-settings.ts'
import type { AttemptFailure } from './failure.ts'

/**
 * Try running an attempt on ACP before allocating any CLI recorder/process.
 * Returns the ACP recording on success, `null` when CLI fallback is allowed,
 * or throws `LlmError` (releasing `slot` and clearing in-flight prompt) when
 * `mcpBridge=true` with `mcpConfigScope="acp"` forbids silent CLI fallback.
 */
export async function tryRunAcpAttempt(
  deps: AttemptDeps,
  input: AttemptInput,
  attemptInput: AttemptInput,
  slot: AttemptSlot,
) {
  const effectiveAgySettings = resolveEffectiveAgySettings(attemptInput)
  // Orchestrator-only overrides are written to the account's settings.json by
  // the ACP path itself, so they no longer force the batch CLI (issue #204).
  // Free-form agySettings still do: persisting them would outlive one call.
  const acpCoversSettings = orchestratorSettingsCoveredByAcp(attemptInput)
  const requiresAcpBridge = attemptInput.cfg.mcpBridge && attemptInput.cfg.mcpConfigScope === 'acp' && !attemptInput.isAux
  const effectiveTransport = attemptInput.transport ?? attemptInput.cfg.transport
  let acpFailureReason: string | undefined
  let acpFailureCode: LlmError['code'] | undefined
  let acpFailureDetail: AttemptFailure | undefined
  let acpRetryAfterMs: number | undefined
  if (effectiveTransport === 'acp' && deps.runAcp && !attemptInput.jsonSchema && (!effectiveAgySettings || acpCoversSettings)) {
    const acpDeps: AttemptDeps = {
      ...deps,
      onAcpPreStreamFailure: (reason: string) => { acpFailureReason = reason; deps.onAcpPreStreamFailure?.(reason) },
      onAcpPreStreamFailureDetail: (failure: AttemptFailure) => {
        acpFailureDetail = failure
        acpRetryAfterMs = failure.retryAfterMs
        deps.onAcpPreStreamFailureDetail?.(failure)
      },
    }
    const acpRec = await deps.runAcp(acpDeps, attemptInput, slot).catch((err: unknown) => {
      if (err instanceof LlmError) {
        acpFailureCode = err.code
        const retry = err.failure.providerRetryAfterMs
        if (typeof retry === 'number' && Number.isFinite(retry) && retry > 0) acpRetryAfterMs = retry
      }
      acpFailureReason = err instanceof Error ? err.message : String(err)
      return null
    })
    if (acpRec !== null) return acpRec
    if (!requiresAcpBridge && input.binding && !attemptInput.binding && input.systemWatermarks?.nextSystemHash && !attemptInput.systemWatermarks?.nextSystemHash) {
      slot.releaseOnce()
      deps.clearInFlightPrompt(input.sessionKey, attemptInput.prompt)
      throw new LlmError('Unable to restore the full prompt after ACP session reset', Err.PROCESS_EXIT)
    }
  }
  if (requiresAcpBridge) {
    slot.releaseOnce()
    deps.clearInFlightPrompt(attemptInput.sessionKey, attemptInput.prompt)
    const acpFailureReasonDetail = acpFailureReason ?? (acpFailureDetail?.message?.trim() ? acpFailureDetail.message.trim() : undefined)
    const detail = acpFallbackBlockDetail({
      ...(attemptInput.jsonSchema ? { jsonSchema: attemptInput.jsonSchema } : {}),
      ...(effectiveAgySettings ? { effectiveAgySettings } : {}),
      acpCoversSettings,
      effectiveTransport,
      hasRunAcp: Boolean(deps.runAcp),
      ...(acpFailureReasonDetail ? { acpFailureReason: acpFailureReasonDetail } : {}),
    })
    throw new LlmError(
      `ACP session failed before streaming${detail ? ` (${detail})` : ''}; refusing silent fallback to CLI -p because mcpConfigScope="acp" with mcpBridge=true would drop all DSH MCP tools. Retry or switch mcpConfigScope to global/workspace.`,
      acpFailureDetail?.code ?? acpFailureCode ?? Err.PROCESS_EXIT,
      acpRetryAfterMs !== undefined && Number.isFinite(acpRetryAfterMs) && acpRetryAfterMs > 0
        ? { providerRetryAfterMs: acpRetryAfterMs }
        : undefined,
    )
  }
  return null
}
