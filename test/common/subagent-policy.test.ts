// Policy helpers for the native AGY subagent / swarm opt-out planes.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildNativePolicyNotice,
  formatRestrictedNativeToolWarning,
  isRestrictedNativeSwarmTool,
  isRestrictedNativeTool,
  isSwarmSlashCommand,
  NATIVE_SUBAGENTS_DISABLED_NOTICE,
  RESTRICTED_NATIVE_SWARM_TOOLS,
} from '../../src/common/subagent-policy.ts'

test('isRestrictedNativeSwarmTool matches built-in swarm tools case/whitespace-insensitively but never mcp_* tools', () => {
  assert.deepEqual([...RESTRICTED_NATIVE_SWARM_TOOLS].sort(), ['swarm', 'swarm_wait'])
  for (const name of ['swarm', 'swarm_wait', ' Swarm ', 'SWARM_WAIT', '\tswarm_wait\n']) {
    assert.equal(isRestrictedNativeSwarmTool(name), true, `${JSON.stringify(name)} must be restricted`)
  }
  for (const ok of ['read_file', 'swarms', 'swarm_wait2', 'invoke_subagent', 'mcp_dsh_swarm', 'mcp__dsh__swarm_wait', 'mcp_swarm', 'mcp__swarm_wait', '']) {
    assert.equal(isRestrictedNativeSwarmTool(ok), false, `${JSON.stringify(ok)} must remain allowed`)
  }
})

test('isRestrictedNativeTool honours every combination of the two independent native-tool planes', () => {
  // Both enabled: nothing is restricted.
  for (const name of ['invoke_subagent', 'browser_subagent', 'swarm', 'swarm_wait', 'mcp_dsh_swarm']) {
    assert.equal(isRestrictedNativeTool(name, { nativeSubagents: true, nativeSwarm: true }), false, name)
  }
  // Only nativeSubagents disabled: subagent tools restricted, swarm untouched.
  const subOnly = { nativeSubagents: false, nativeSwarm: true }
  assert.equal(isRestrictedNativeTool('invoke_subagent', subOnly), true)
  assert.equal(isRestrictedNativeTool('browser_subagent', subOnly), true)
  assert.equal(isRestrictedNativeTool('swarm', subOnly), false)
  assert.equal(isRestrictedNativeTool('swarm_wait', subOnly), false)
  assert.equal(isRestrictedNativeTool('mcp_dsh_invoke_subagent', subOnly), false)
  // Only nativeSwarm disabled: swarm tools restricted, subagent tools untouched.
  const swarmOnly = { nativeSubagents: true, nativeSwarm: false }
  assert.equal(isRestrictedNativeTool('swarm', swarmOnly), true)
  assert.equal(isRestrictedNativeTool('swarm_wait', swarmOnly), true)
  assert.equal(isRestrictedNativeTool('invoke_subagent', swarmOnly), false)
  assert.equal(isRestrictedNativeTool('mcp_dsh_swarm', swarmOnly), false)
  // Both disabled: every unprefixed native tool of either plane is restricted.
  const bothOff = { nativeSubagents: false, nativeSwarm: false }
  for (const name of ['invoke_subagent', 'swarm', 'swarm_wait']) {
    assert.equal(isRestrictedNativeTool(name, bothOff), true, name)
  }
  for (const name of ['mcp_dsh_invoke_subagent', 'mcp__dsh__swarm', 'read_file']) {
    assert.equal(isRestrictedNativeTool(name, bothOff), false, name)
  }
})

test('isSwarmSlashCommand recognises only swarm command tokens', () => {
  for (const yes of ['/swarm', '/swarm split tasks', 'swarm', 'SWARM now', '/aswarm', '/aswarm split tests', '  /swarm  ', '/SWARM\targs']) {
    assert.equal(isSwarmSlashCommand(yes), true, yes)
  }
  for (const no of ['/swarm_wait', '/acmd list', '/acmd swarm', '/acmd /swarm', '/swarms', '/swarmx', 'swarmx', '', '   ', '/plan']) {
    assert.equal(isSwarmSlashCommand(no), false, no)
  }
})

test('buildNativePolicyNotice lists only the disabled planes', () => {
  assert.equal(buildNativePolicyNotice({ nativeSubagents: true, nativeSwarm: true }), null)
  const subOnly = buildNativePolicyNotice({ nativeSubagents: false, nativeSwarm: true })
  assert.equal(subOnly, NATIVE_SUBAGENTS_DISABLED_NOTICE)
  const swarmOnly = buildNativePolicyNotice({ nativeSubagents: true, nativeSwarm: false })
  assert.ok(swarmOnly !== null)
  assert.ok(swarmOnly.includes('`swarm`') && swarmOnly.includes('`swarm_wait`'))
  assert.ok(swarmOnly.includes('/swarm') && swarmOnly.includes('/aswarm'))
  assert.ok(!swarmOnly.includes('invoke_subagent'), 'must not mention subagent tools when only swarm is off')
  const both = buildNativePolicyNotice({ nativeSubagents: false, nativeSwarm: false })
  assert.ok(both !== null)
  assert.ok(both.includes(NATIVE_SUBAGENTS_DISABLED_NOTICE))
  assert.ok(both.includes(swarmOnly))
  assert.equal(both, `${NATIVE_SUBAGENTS_DISABLED_NOTICE}\n\n${swarmOnly}`)
})

test('formatRestrictedNativeToolWarning reports an observed call without claiming it was blocked', () => {
  const swarmOnly = formatRestrictedNativeToolWarning('swarm', { nativeSubagents: true, nativeSwarm: false })
  assert.match(swarmOnly, /^Observed restricted native AGY tool call `swarm`/)
  assert.ok(swarmOnly.includes('nativeSwarm=false'))
  assert.ok(!swarmOnly.includes('nativeSubagents=false'))
  assert.doesNotMatch(swarmOnly, /blocked/i)

  const subOnly = formatRestrictedNativeToolWarning('invoke_subagent', { nativeSubagents: false, nativeSwarm: true })
  assert.ok(subOnly.includes('nativeSubagents=false'))
  assert.ok(!subOnly.includes('nativeSwarm=false'))
  assert.doesNotMatch(subOnly, /blocked/i)

  const noMatch = formatRestrictedNativeToolWarning('invoke_subagent', { nativeSubagents: true, nativeSwarm: false })
  assert.doesNotMatch(noMatch, /blocked/i)
})
