// Policy helpers for restricting agy's built-in tools when DSH owns delegation
// or single-sided execution (`nativeSubagents: false`, issue #258).

export interface NativeToolPolicyOptions {
  /** True when `mcpBridge` is enabled with `mcpBridgeScope === 'all'` (DSH supplies basic file/shell tools too). */
  singleSidedBridge?: boolean
}

/** Built-in agy subagent / browser-subagent tools blocked whenever `nativeSubagents` is disabled. */
export const RESTRICTED_NATIVE_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
])

/** AGY-side MCP transport tools that invoke bridged DSH tools rather than native AGY work. */
const MCP_TRANSPORT_TOOLS = new Set(['call_mcp_tool', 'list_resources', 'read_resource'])

/**
 * Compute whether `singleSidedBridge` hard-off applies for the current config:
 * only when native AGY subagents are off AND the reverse MCP bridge exposes
 * `all` DSH tools (including `read`/`write`/`edit`/`pwsh`). Under `host-only`
 * or `mcpBridge: false`, DSH omits basic file/shell tools so blocking AGY's
 * built-in file/command tools would leave neither side able to read or run.
 */
export function isSingleSidedBridgeActive(
  cfg?: { nativeSubagents?: boolean; mcpBridge?: boolean; mcpBridgeScope?: string },
): boolean {
  return cfg?.nativeSubagents === false && cfg?.mcpBridge === true && cfg?.mcpBridgeScope === 'all'
}

/**
 * True when an unprefixed tool call targets a restricted AGY-native tool.
 * MCP-prefixed tools (`mcp_*` / `mcp__*`) and MCP transports (`call_mcp_tool`,
 * `list_resources`, `read_resource`) are never restricted.
 *
 * When `opts.singleSidedBridge` is true, enforcement is fail-closed across ALL
 * unprefixed AGY-native tools (`read_file`, `write_file`, `edit_file`,
 * `run_command`, `grep_search`, `list_dir`, `manage_task`, `swarm`, etc.).
 */
export function isRestrictedNativeSubagentTool(name: string, opts?: NativeToolPolicyOptions): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === '' || normalized.startsWith('mcp_') || normalized.startsWith('mcp__')) return false
  if (MCP_TRANSPORT_TOOLS.has(normalized)) return false
  if (opts?.singleSidedBridge) return true
  return RESTRICTED_NATIVE_SUBAGENT_TOOLS.has(normalized)
}

/** Prompt directive injected for foreground turns when `nativeSubagents` is disabled. */
export const NATIVE_SUBAGENTS_DISABLED_NOTICE =
  'Native AGY subagent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`) are DISABLED for this session. Do NOT invoke them. Handle sub-tasks directly in this turn or use the bridged DSH MCP tools when exposed.'

/** Stronger prompt directive injected when `nativeSubagents=false` and `mcpBridgeScope=all`. */
export const SINGLE_SIDED_BRIDGE_DISABLED_NOTICE =
  'ALL AGY-native tools (`read_file`, `view_file`, `write_file`, `write_to_file`, `edit_file`, `replace_file_content`, `multi_replace_file_content`, `run_command`, `list_dir`, `grep_search`, `find_by_name`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `browser_subagent`, `swarm`, `run_workflow`, `schedule`, `manage_task`, `send_message`) are DISABLED for this session. Use ONLY the bridged DSH/SWS MCP tools (`read`, `write`, `edit`, `apply_patch`, `pwsh`, `grep`, `glob`, `subagent`, `team_*`, `sws_*`, `toolbox`, etc.) via the `dsh-tools` MCP server or `call_mcp_tool`. Never fall back to AGY-native tools; if a bridged tool is missing or denied, report it.'

/** Human-visible notice recorded once if agy attempts a restricted native tool anyway. */
export function formatRestrictedSubagentWarning(toolName: string, singleSidedBridge = false): string {
  if (singleSidedBridge) {
    return `AGY-native tool \`${toolName}\` is disabled in single-sided DSH mode (nativeSubagents=false, mcpBridgeScope=all). Stopped/blocked \`${toolName}\`; use only bridged DSH MCP tools.`
  }
  return `Native AGY subagent tools are disabled in DSH settings (nativeSubagents=false). Blocked/flagged \`${toolName}\`; use DSH tools or execute directly in this turn.`
}
