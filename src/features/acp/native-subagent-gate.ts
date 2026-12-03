// Per-session ACP gate for AGY-native black-box subagents (issue #258).
//
// The prompt ban is advisory and `auto`/`skip` permission modes would authorize
// whatever agy asks for, so the transport must deny these tools itself. The
// state is a LEASE per round, not a boolean:
//
//  * A round arms the guard with a generation token and releases exactly that
//    token. Overlapping rounds keep ALL their leases, so settling one can never
//    unguard another prompt that is still in flight, and a late settle from an
//    older round cannot disarm a newer one.
//  * The lease outlives the LOCAL turn: a timeout / abort / schedule release
//    returns while `session/prompt` is still pending on agy's side, and a late
//    permission request for that round must still be denied.
//  * `session/close` keeps the session blocked until the close RPC settles, so a
//    permission request racing the close is denied too. A FAILED close (timeout,
//    RPC error, live process) leaves the in-flight prompt leases untouched.
import type { PermissionMode } from '../../common/types.ts'
import {
  isBlockedNativeSubagentPermission,
  nativeSubagentBlockedStep,
  type NativeSubagentGuardStep,
} from '../../common/subagent-guard.ts'
import { pickPermissionOption } from './protocol.ts'

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' }

export class NativeSubagentGate {
  /** sessionId → the still-unsettled lease tokens of every in-flight round. */
  private readonly leases = new Map<string, Set<number>>()
  /** Sessions whose `session/close` RPC is still in flight. */
  private readonly closing = new Set<string>()
  private generation = 0

  /**
   * Arm one round; the returned token authorizes exactly one release. Session
   * ids are opaque, so the raw string is the key — only blank ids are refused.
   */
  arm(sessionId: string): number {
    if (sessionId.trim() === '') return 0
    const lease = ++this.generation
    const open = this.leases.get(sessionId)
    if (open === undefined) this.leases.set(sessionId, new Set([lease]))
    else open.add(lease)
    return lease
  }

  /** Drop exactly this lease; the session stays armed while any other is open. */
  release(sessionId: string, lease: number): void {
    if (lease === 0 || sessionId.trim() === '') return
    const open = this.leases.get(sessionId)
    if (open === undefined) return
    open.delete(lease)
    if (open.size === 0) this.leases.delete(sessionId)
  }

  isArmed(sessionId: string): boolean {
    return (this.leases.get(sessionId)?.size ?? 0) > 0
  }

  /** True while this session's permission requests must be denied. */
  denies(sessionId: string, params: Record<string, unknown>): boolean {
    if (!this.isArmed(sessionId) && !this.closing.has(sessionId)) return false
    return isBlockedNativeSubagentPermission(params, false)
  }

  /** Keep the session blocked while its close RPC is in flight. */
  beginClose(sessionId: string): void {
    if (sessionId.trim() !== '') this.closing.add(sessionId)
  }

  /**
   * Drop the close state. Leases are cleared ONLY when the close really
   * completed (a successful `session/close` or a dead process): a local 10s
   * timeout leaves the prompt RPC in flight, so its lease must keep guarding.
   */
  finishClose(sessionId: string, clearLeases = true): void {
    this.closing.delete(sessionId)
    if (clearLeases) this.leases.delete(sessionId)
  }

  clear(): void {
    this.leases.clear()
    this.closing.clear()
  }
}

/**
 * Outcome for one `session/request_permission` frame.
 *
 * A missing / non-string / blank `sessionId` cannot be attributed to a guarded
 * session, so it fails CLOSED instead of being coerced into another session's
 * policy. The RAW id is used as the lookup key (ids are opaque — trim() would
 * silently miss a lease registered under `' sid-1 '`). An armed session denies
 * the guarded tools regardless of permission mode (`plan` = reject), and cancels
 * when agy offers no deny option.
 */
export function nativeGuardPermissionOutcome(
  gate: NativeSubagentGate,
  params: Record<string, unknown>,
  mode: PermissionMode,
): AcpPermissionOutcome {
  const sessionId = params.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return { outcome: 'cancelled' }
  return pickPermissionOption(params, gate.denies(sessionId, params) ? 'plan' : mode)
}

/** One diagnostic step per guarded tool per round. */
export class NativeSubagentNoticeLog {
  private readonly seen = new Set<string>()

  /** The step to record for this update, or null when it was already reported. */
  take(update: Record<string, unknown>, nativeSubagents: boolean): NativeSubagentGuardStep | null {
    const step = nativeSubagentBlockedStep(update, nativeSubagents)
    if (step === null || this.seen.has(step.stepKey)) return null
    this.seen.add(step.stepKey)
    return step
  }
}
