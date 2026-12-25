// Policy helpers for restricting agy's built-in subagent and swarm tools when
// DSH owns orchestration (`nativeSubagents: false`, issue #258; `nativeSwarm`).

/** Built-in agy subagent / browser-subagent tools blocked when `nativeSubagents` is disabled. */
export const RESTRICTED_NATIVE_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
])

/**
 * True when an unprefixed tool call targets one of agy's native subagent tools.
 * MCP-prefixed tools (e.g. DSH's own bridged subagent tools under `mcp_*`) are never restricted.
 */
export function isRestrictedNativeSubagentTool(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === '' || normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false
  return RESTRICTED_NATIVE_SUBAGENT_TOOLS.has(normalized)
}

/** Prompt directive injected for foreground turns when `nativeSubagents` is disabled. */
export const NATIVE_SUBAGENTS_DISABLED_NOTICE =
  'Native AGY subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`) are DISABLED for this session. Do NOT invoke them. Handle sub-tasks directly in this turn or use the bridged DSH MCP tools when exposed.'

/** Human-visible notice recorded once if agy attempts a restricted native subagent tool anyway. */
export function formatRestrictedSubagentWarning(toolName: string): string {
  return `Native AGY subagent tools are disabled in DSH settings (nativeSubagents=false). Blocked/flagged \`${toolName}\`; use DSH tools or execute directly in this turn.`
}

/** Built-in agy swarm tools blocked when `nativeSwarm` is disabled. */
export const RESTRICTED_NATIVE_SWARM_TOOLS = new Set(['swarm', 'swarm_wait'])

/** The two independent native-tool planes DSH can opt out of. */
export interface NativeToolPolicy {
  nativeSubagents: boolean
  nativeSwarm: boolean
}

/**
 * True when an unprefixed tool call targets one of agy's native swarm tools.
 * MCP-prefixed tools (e.g. DSH's own bridged tools under `mcp_*`) are never restricted.
 */
export function isRestrictedNativeSwarmTool(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === '' || normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false
  return RESTRICTED_NATIVE_SWARM_TOOLS.has(normalized)
}

/** True when `name` is restricted by either disabled plane of `policy`. */
export function isRestrictedNativeTool(name: string, policy: NativeToolPolicy): boolean {
  return (!policy.nativeSubagents && isRestrictedNativeSubagentTool(name))
    || (!policy.nativeSwarm && isRestrictedNativeSwarmTool(name))
}

const SWARM_SLASH_COMMAND_TOKENS = new Set(['/swarm', 'swarm', '/aswarm'])

/**
 * True when the leading command token is agy's swarm command (`/swarm`,
 * `swarm`, or `/aswarm`). Other commands (e.g. `/acmd list`) are untouched.
 */
export function isSwarmSlashCommand(commandLine: string): boolean {
  const trimmed = commandLine.trim()
  if (trimmed === '') return false
  const token = trimmed.split(/\s+/, 1)[0]!.toLowerCase()
  return SWARM_SLASH_COMMAND_TOKENS.has(token)
}

/** Prompt directive injected for foreground turns when `nativeSwarm` is disabled. */
const NATIVE_SWARM_DISABLED_NOTICE =
  'Native AGY swarm tools (`swarm`, `swarm_wait`) and the `/swarm` / `/aswarm` slash commands are DISABLED for this session. Do NOT invoke them. Handle orchestration directly in this turn or use the bridged DSH MCP tools when exposed.'

/**
 * Prompt notice for the disabled native-tool planes of `policy`; null when both
 * planes are enabled. Only the actually disabled plane(s) are listed.
 */
export function buildNativePolicyNotice(policy: NativeToolPolicy): string | null {
  const parts: string[] = []
  if (!policy.nativeSubagents) parts.push(NATIVE_SUBAGENTS_DISABLED_NOTICE)
  if (!policy.nativeSwarm) parts.push(NATIVE_SWARM_DISABLED_NOTICE)
  return parts.length > 0 ? parts.join('\n\n') : null
}

/**
 * Event-side notice for an observed call to a restricted native tool. Reports
 * what was observed and which setting forbids it; does not claim the call was blocked.
 */
export function formatRestrictedNativeToolWarning(toolName: string, policy: NativeToolPolicy): string {
  const disabled: string[] = []
  if (!policy.nativeSubagents && isRestrictedNativeSubagentTool(toolName)) disabled.push('nativeSubagents=false')
  if (!policy.nativeSwarm && isRestrictedNativeSwarmTool(toolName)) disabled.push('nativeSwarm=false')
  const settings = disabled.length > 0 ? disabled.join(', ') : 'native tool policy'
  return `Observed restricted native AGY tool call \`${toolName}\` while disabled in DSH settings (${settings}); use DSH tools or execute directly in this turn.`
}
