// AGY-native black-box subagents (issue #258).
//
// `agy` ships its own orchestration tools — `invoke_subagent`,
// `define_subagent`, `manage_subagents`, `browser_subagent` — plus the
// `swarm` / `run_workflow` entry points. They are named DIFFERENTLY from the
// DSH/SWS tools (`subagent`, `subagent_fork`, `sws_subagent`,
// `sws_team_dispatch`), so the prompt's same-name collision hint cannot stop
// them: a model can still spawn an agy-internal subagent inside one turn and
// bypass SWS routing, quota accounting and the shared task board.
//
// This module is the single predicate set shared by the prompt layer, the ACP
// runtime gate, the slash-command boundary and the client UI. It is a leaf under
// `common/` so every layer may import it, and it holds no state.
import type { AgyEvent } from './types/events.ts'

/**
 * AGY's proprietary subagent tools. Kept separate from the orchestration entry
 * points so a caller can talk about "the subagent tools" precisely.
 */
export const AGY_NATIVE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
])

/** AGY's native orchestration entry points: they spawn the same black boxes. */
export const AGY_NATIVE_ORCHESTRATION_TOOLS: readonly string[] = ['swarm', 'run_workflow']

/**
 * Every tool the guard blocks. ACP permission requests and turn diagnostics
 * match this set — `swarm` / `run_workflow` included, because an orchestration
 * command spawns agy-internal agents exactly like `invoke_subagent` does.
 */
export const AGY_NATIVE_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  ...AGY_NATIVE_SUBAGENT_TOOLS,
  ...AGY_NATIVE_ORCHESTRATION_TOOLS,
])

/** Bridged DSH tools keep this prefix (`mcp_dsh-tools-4242_subagent`). */
export const BRIDGE_TOOL_PREFIX = 'mcp_'

/**
 * DSH/SWS tools a turn may delegate through while native subagents are off.
 * Ordered from the most SWS-aware to the plainest host primitive.
 */
export const DSH_DELEGATION_TOOLS: readonly string[] = [
  'sws_team_dispatch',
  'sws_subagent',
  'subagent_fork',
  'subagent',
]

/**
 * The head-of-prompt ban for one turn (issue #258). Single source of truth for
 * the chat prompt and the out-of-band `agy_ask` one-shot.
 *
 * `routes` are delegation tools the CALLER verified are really callable; an
 * empty list means this turn has no bridged delegation route, so the instruction
 * is to do the work locally instead of naming a tool nobody can call.
 */
export function nativeSubagentBanText(routes: readonly string[] = [], bridgeServer?: string): string {
  const blocked = [...AGY_NATIVE_SUBAGENT_TOOLS].join(', ')
  const orchestration = AGY_NATIVE_ORCHESTRATION_TOOLS.join(' or ')
  const delegation = routes.length > 0 && bridgeServer !== undefined && bridgeServer !== ''
    ? `Use only the DSH/SWS delegation tools bridged on MCP server ${bridgeServer}: ${routes.join(', ')}.`
    : 'This session exposes no bridged DSH/SWS delegation tool, so do the work yourself in this turn instead of spawning an agy subagent.'
  return 'AGY-native subagent orchestration is DISABLED in this session (nativeSubagents=false). '
    + `Do NOT call AGY's built-in ${blocked}.`
    + ` Do NOT call AGY's built-in ${orchestration} orchestration tools either.`
    + ' ' + delegation
    + ' Every delegation must carry DSH/SWS routing, quota accounting and the shared task board.\n\n'
}

/** AGY slash commands that forward straight into agy's native orchestration. */
const NATIVE_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  'swarm',
  'teamwork',
  'browser',
  'run_workflow',
  'subagent',
  ...AGY_NATIVE_SUBAGENT_TOOLS,
])

/** ACP fields that ARE the tool identity (machine names, authoritative). */
const STRUCTURED_KEYS: readonly string[] = ['name', 'toolName']

/** ACP fields that merely DESCRIBE the call for humans. */
const DISPLAY_KEYS: readonly string[] = ['title', 'kind']

/**
 * Bounded label matcher for the display-only fallback. agy sometimes reports a
 * human title ("calling invoke_subagent: run the build") and nothing else, so
 * the tool name must be the WHOLE leading token; a title that merely mentions a
 * tool name later in the sentence is not a match.
 */
const LABEL_RE = /^(?:calling\s+)?(invoke_subagent|define_subagent|manage_subagents|browser_subagent|swarm|run_workflow)(?:$|[\s:([.])/i

function normalize(raw: string): string {
  return raw.trim().toLowerCase()
}

/** A bridged MCP tool name (`mcp_…`) is DSH's own tool, never an AGY built-in. */
export function isBridgedToolName(toolName: string): boolean {
  return normalize(toolName).startsWith(BRIDGE_TOOL_PREFIX)
}

/** The guarded tool an exact machine name refers to, or `null`. */
function guardedToolName(candidate: string): string | null {
  const name = normalize(candidate)
  return name !== '' && AGY_NATIVE_GUARDED_TOOLS.has(name) ? name : null
}

/**
 * Canonical guarded tool a STRUCTURED identity names, or `null`.
 * Bridged names (`mcp_…`) never match.
 */
export function nativeSubagentToolOf(toolName: string): string | null {
  const name = normalize(toolName)
  if (name === '' || isBridgedToolName(name)) return null
  return guardedToolName(name)
}

interface ToolIdentity {
  /** Machine names: authoritative when present. */
  structured: string[]
  /** Human labels: consulted only when nothing structured was reported. */
  display: string[]
}

function stringsOf(source: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = []
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
  }
  return out
}

/** Split one ACP tool report into structured identities and display labels. */
export function toolIdentityOf(source: Record<string, unknown>): ToolIdentity {
  const structured = stringsOf(source, STRUCTURED_KEYS)
  const display = stringsOf(source, DISPLAY_KEYS)
  const call = source.toolCall
  if (call !== null && typeof call === 'object') {
    const nested = call as Record<string, unknown>
    structured.push(...stringsOf(nested, STRUCTURED_KEYS))
    display.push(...stringsOf(nested, DISPLAY_KEYS))
  }
  return { structured, display }
}

/**
 * The guarded tool one ACP tool report targets, or `null`.
 *
 * A STRUCTURED identity is authoritative: if ANY structured name is a bridged
 * MCP name the call is DSH's own tool and stays allowed, even when its title
 * mentions `invoke_subagent`; otherwise only structured names are matched, so a
 * descriptive title can never promote an unrelated tool. Display labels are
 * consulted ONLY when nothing structured was reported — and a bare title is
 * matched on its leading token, never exempted for looking like a bridge name.
 */
export function guardedToolOf(source: Record<string, unknown>): string | null {
  const { structured, display } = toolIdentityOf(source)
  if (structured.length > 0) {
    if (structured.some(isBridgedToolName)) return null
    for (const identity of structured) {
      const hit = guardedToolName(identity)
      if (hit !== null) return hit
    }
    return null
  }
  for (const label of display) {
    const match = LABEL_RE.exec(label.trim())
    if (match) return (match[1] ?? '').toLowerCase()
  }
  return null
}

/**
 * Whether this tool call must be blocked while `nativeSubagents` is false.
 * `nativeSubagents: true` is a no-op and bridged MCP tools never match.
 */
export function isBlockedNativeSubagentTool(toolName: string, nativeSubagents: boolean): boolean {
  if (nativeSubagents) return false
  return nativeSubagentToolOf(toolName) !== null
}

/** Canonical AGY-native tool targeted by an ACP permission request, or `null`. */
export function blockedNativeSubagentPermission(
  params: Record<string, unknown>,
  nativeSubagents: boolean,
): string | null {
  if (nativeSubagents) return null
  return guardedToolOf(params)
}

/**
 * ACP permission gate: `true` when this `session/request_permission` targets an
 * AGY-native tool and the session runs with `nativeSubagents: false`.
 */
export function isBlockedNativeSubagentPermission(
  params: Record<string, unknown>,
  nativeSubagents: boolean,
): boolean {
  return blockedNativeSubagentPermission(params, nativeSubagents) !== null
}

/**
 * The AGY slash command a raw command line would forward into native
 * orchestration (`swarm`, `teamwork`, `browser`, `run_workflow`, `subagent`,
 * `invoke_subagent`, …), or `null`. Leading slashes and case are ignored, so
 * `/acmd /swarm` is caught exactly like `/aswarm`.
 */
export function blockedNativeSlashCommand(rawCmd: string, nativeSubagents: boolean): string | null {
  if (nativeSubagents) return null
  const first = rawCmd.trim().replace(/^\/+/, '').split(/[\s,;]+/)[0]
  if (first === undefined) return null
  const command = first.toLowerCase()
  if (NATIVE_SLASH_COMMANDS.has(command)) return command
  // ANY `*_subagent` name is an AGY-proprietary black-box agent by construction
  // (`/acmd /review_subagent`, custom agents, …), so a fixed set is not enough.
  return command.endsWith('_subagent') && /^[a-z0-9][a-z0-9_-]*_subagent$/i.test(command) ? command : null
}

/**
 * Refusal text for a blocked native-orchestration command (issue #258).
 *
 * Shared by the DSH slash-command layer and prompt assembly so both boundaries
 * explain the same way out instead of growing two drifting messages.
 */
export function nativeSlashRefusalText(command: string): string {
  return [
    '**原生编排命令 `/' + command + '` 已禁用（nativeSubagents=false）。**',
    '',
    '该命令会把工作转交给 Antigravity 内置的黑盒子代理，绕过 SWS 路由、配额审计与共享任务板。',
    '请改用 DSH / SWS 工具委派（`sws_team_dispatch`、`sws_subagent`、`subagent`、`subagent_fork`）。',
    '确实需要 AGY 原生编排时，先在设置中开启 `nativeSubagents`（或 `DSH_AGY_NATIVE_SUBAGENTS=1`）后重试。',
  ].join('\n')
}

export interface NativeSubagentBlockedNotice {
  /** Dedupe key: one diagnostic step per tool per guarded round. */
  key: string
  /** Canonical AGY-native tool name. */
  tool: string
  text: string
}

/**
 * Diagnostic notice for a `tool_call` AGY attempted while the guard is on.
 *
 * Returns `null` for `nativeSubagents: true`, for every other update kind and
 * for bridged MCP tools. `tool_call_update` frames are ignored on purpose: one
 * attempted call must warn once, not once per status frame. The wording states
 * what actually happened — a detected attempt, denied when agy asked permission.
 */
export function nativeSubagentBlockedNotice(
  update: Record<string, unknown>,
  nativeSubagents: boolean,
): NativeSubagentBlockedNotice | null {
  if (nativeSubagents) return null
  if (update.sessionUpdate !== 'tool_call') return null
  const tool = guardedToolOf(update)
  if (tool === null) return null
  return {
    key: 'agy-native-subagent-blocked-' + tool,
    tool,
    text: '[agy-link] nativeSubagents=false：检测到受限原生工具调用尝试: '
      + tool
      + '（仅在收到 ACP 权限回调时拒绝，此日志不代表已观察到拒绝结果）',
  }
}

export type NativeSubagentGuardStep = Extract<AgyEvent, { kind: 'step' }>

/** The recorded step for a blocked attempt (construction lives here, not in the caller). */
export function buildNativeSubagentGuardStep(notice: NativeSubagentBlockedNotice): NativeSubagentGuardStep {
  return {
    kind: 'step',
    stepKey: notice.key,
    stepKind: 'subagent',
    text: notice.text,
    state: 'DONE',
    raw: { kind: 'native-subagent-guard', tool: notice.tool },
  }
}

/** Notice + step for one ACP update, or `null` when nothing was blocked. */
export function nativeSubagentBlockedStep(
  update: Record<string, unknown>,
  nativeSubagents: boolean,
): NativeSubagentGuardStep | null {
  const notice = nativeSubagentBlockedNotice(update, nativeSubagents)
  return notice === null ? null : buildNativeSubagentGuardStep(notice)
}
