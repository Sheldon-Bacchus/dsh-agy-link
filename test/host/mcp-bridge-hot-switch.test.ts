import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  mcpServerKey,
  registerBridgeMcpConfig,
  startMcpBridge,
  syncBridgeRegistryTargets,
  teardownBridgeState,
  type BridgeRegistryState,
} from '../../src/host/mcp-bridge.ts'

test('registerBridgeMcpConfig does not record registration or notify when disk write fails, and succeeds on retry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-write-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = await startMcpBridge({ bridgeScript: '/unused/bridge.mjs', tools: () => undefined, allowlist: () => '' })
  t.after(() => bridge.close())

  let notes = 0
  const wrappedBridge = {
    ...bridge,
    noteToolsChanged: () => { notes++; bridge.noteToolsChanged() },
  }
  const state: BridgeRegistryState = { bridge: wrappedBridge, restores: [] }
  // Make the parent path a regular file so mkdirSync/write fails deterministically cross-platform.
  const blocker = join(dir, 'blocked-parent')
  writeFileSync(blocker, 'not-a-dir')
  const blockedTarget = join(blocker, 'mcp_config.json')

  registerBridgeMcpConfig(state, blockedTarget, false)
  assert.equal(state.restores.length, 0, 'failed write must not push a restore hook')
  assert.equal(notes, 0, 'failed write must not notify tools changed')

  // Remove blocker and retry the exact same target path: it must now write & record!
  rmSync(blocker, { force: true })
  registerBridgeMcpConfig(state, blockedTarget, false)
  assert.equal(state.restores.length, 1, 'retry after writable parent succeeds')
  assert.equal(notes, 1)
  assert.equal(existsSync(blockedTarget), true)

  await teardownBridgeState(state)
  assert.equal(existsSync(blockedTarget), false)
})

test('syncBridgeRegistryTargets differentially undoes out-of-scope disk entries on mcpConfigScope hot-switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-hotswitch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = await startMcpBridge({ bridgeScript: '/unused/bridge.mjs', tools: () => undefined, allowlist: () => '' })
  const state: BridgeRegistryState = { bridge, restores: [] }
  t.after(() => teardownBridgeState(state))

  const globalHome = join(dir, 'global', '.gemini')
  const globalFile = join(globalHome, 'config', 'mcp_config.json')
  const accountFile = join(dir, 'account1', '.gemini', 'config', 'mcp_config.json')
  const workspaceFile = join(dir, 'workspace', '.mcp.json')
  const key = mcpServerKey(bridge.port)

  // Global file pre-exists with a foreign MCP server that must survive undos.
  mkdirSync(join(globalHome, 'config'), { recursive: true })
  writeFileSync(globalFile, JSON.stringify({ mcpServers: { other: { command: 'other-mcp' } } }, null, 2) + '\n')

  // 1. Scope = both -> global + account + workspace are written.
  syncBridgeRegistryTargets(state, [globalFile, accountFile, workspaceFile], false)
  assert.equal(state.restores.length, 3)
  assert.ok(key in (JSON.parse(readFileSync(globalFile, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers)
  assert.equal(existsSync(accountFile), true)
  assert.equal(existsSync(workspaceFile), true)

  // Create descriptor cache for global to verify differential prune on scope exit.
  const globalCache = join(globalHome, 'antigravity-cli', 'mcp', key)
  mkdirSync(globalCache, { recursive: true })

  // 2. Hot-switch to workspace -> global & account entries must be undone cleanly; workspace stays.
  syncBridgeRegistryTargets(state, [workspaceFile], false)
  assert.equal(state.restores.length, 1)
  const globalAfterWorkspace = JSON.parse(readFileSync(globalFile, 'utf8')) as { mcpServers: Record<string, unknown> }
  assert.equal(key in globalAfterWorkspace.mcpServers, false, 'global entry removed when leaving scope')
  assert.deepEqual(globalAfterWorkspace.mcpServers.other, { command: 'other-mcp' }, 'foreign entry preserved')
  assert.equal(existsSync(accountFile), false, 'created account registry deleted when leaving scope')
  assert.equal(existsSync(globalCache), false, 'bridge descriptor cache pruned for exited target')
  assert.equal(existsSync(workspaceFile), true, 'workspace entry remains registered')

  // 3. Hot-switch to acp (empty target list) -> workspace entry is undone too.
  syncBridgeRegistryTargets(state, [], false)
  assert.equal(state.restores.length, 0)
  assert.equal(existsSync(workspaceFile), false, 'workspace registry removed when switching to acp')

  // 4. Hot-switch back to global -> global + account re-register cleanly.
  syncBridgeRegistryTargets(state, [globalFile, accountFile], false)
  assert.equal(state.restores.length, 2)
  assert.ok(key in (JSON.parse(readFileSync(globalFile, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers)
  assert.equal(existsSync(accountFile), true)
})

test('registerBridgeMcpConfig cleanly restores prior registration when schemaDoctor toggles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-doctor-toggle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = await startMcpBridge({ bridgeScript: '/unused/bridge.mjs', tools: () => undefined, allowlist: () => '' })
  const state: BridgeRegistryState = { bridge, restores: [] }

  const file = join(dir, 'mcp_config.json')
  const original = JSON.stringify({ mcpServers: { godot: { command: 'godot-mcp' } } }, null, 2) + '\n'
  writeFileSync(file, original)

  registerBridgeMcpConfig(state, file, true)
  registerBridgeMcpConfig(state, file, false)
  assert.equal(state.restores.length, 1)

  await teardownBridgeState(state)
  assert.equal(readFileSync(file, 'utf8'), original, 'final teardown must restore exact pre-bridge content')
})
