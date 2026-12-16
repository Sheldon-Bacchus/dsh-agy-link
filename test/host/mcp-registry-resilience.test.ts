import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { makeRegistryRestore, syncStandaloneSchemaDoctor } from '../../src/host/mcp-registry.ts'
import { registerBridgeMcpConfig, retryPendingRestores, syncBridgeRegistryTargets, teardownBridgeState, writeMcpConfig, type PendingRegistryRestore } from '../../src/host/mcp-registry-sync.ts'
import { mcpServerKey } from '../../src/host/mcp-bridge.ts'

interface FakeBridge {
  bridgeScript: string
  token: string
  url: string
  port: number
  noteToolsChanged: () => void
  close: () => Promise<void>
}

function fakeBridge(port = 43210): FakeBridge {
  return { bridgeScript: '/unused/bridge.mjs', token: 'tok', url: 'http://127.0.0.1:' + port, port, noteToolsChanged: () => {}, close: async () => undefined }
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-registry-resilience-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Config nested under `dir` keeps the sibling antigravity-cli/mcp cache root inside the temp dir. */
function registryLayout(dir: string): { file: string; cacheDir: string } {
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  const cacheDir = join(dir, 'antigravity-cli', 'mcp', 'dsh-tools-51007')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'tool.json'), '{}')
  return { file: join(configDir, 'mcp_config.json'), cacheDir }
}

function writeForeignSamePort(file: string, bridge: FakeBridge): string {
  const bytes = JSON.stringify({
    mcpServers: {
      [mcpServerKey(bridge.port)]: {
        type: 'stdio',
        command: process.execPath,
        args: ['/other/bridge.mjs'],
        env: {
          DSH_MCP_URL: bridge.url,
          DSH_MCP_TOKEN: 'tok-B',
          DSH_MCP_PID: '2222',
          DSH_MCP_SERVER_KEY: mcpServerKey(bridge.port),
        },
      },
    },
  }, null, 2) + '\n'
  writeFileSync(file, bytes)
  return bytes
}

function assertForeignIntact(file: string, bBytes: string, cacheDir: string): void {
  assert.equal(readFileSync(file, 'utf8'), bBytes, 'foreign host entry untouched')
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, { env: { DSH_MCP_TOKEN: string } }> }
  assert.equal(parsed.mcpServers[mcpServerKey(51007)]?.env.DSH_MCP_TOKEN, 'tok-B')
  assert.equal(existsSync(join(cacheDir, 'tool.json')), true, 'foreign host tool-state cache untouched')
}

describe('P1-1/P1-2: MCP registry restore and write refusal', () => {
  test('makeRegistryRestore reports vanished as success and real I/O errors as failure', (t) => {
    const dir = tempDir(t)
    const missing = join(dir, 'missing.json')
    const vanish = makeRegistryRestore({ file: missing, key: 'k', previous: null, writtenBytes: '{}' })
    assert.equal(vanish(), true)

    // A directory path makes readFileSync fail with a non-ENOENT I/O error (EISDIR/EPERM).
    const blocked = join(dir, 'blocked.json')
    mkdirSync(blocked)
    const hook = makeRegistryRestore({ file: blocked, key: 'k', previous: null, writtenBytes: '{}' })
    assert.equal(hook(), false)
  })

  test('makeRegistryRestore removes a host-created file and treats later ENOENT as success', (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'mcp.json')
    const written = JSON.stringify({ mcpServers: { 'dsh-tools-1': { command: 'node' } } }, null, 2) + '\n'
    writeFileSync(file, written)
    const restore = makeRegistryRestore({ file, key: 'dsh-tools-1', previous: null, writtenBytes: written })
    assert.equal(restore(), true)
    assert.equal(existsSync(file), false)
    assert.equal(restore(), true)
  })

  test('makeRegistryRestore ignores foreign rewrites, parse failures and non-object roots', (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'foreign.json')
    const written = JSON.stringify({ mcpServers: { 'dsh-tools-1': { command: 'node' } } }, null, 2) + '\n'
    writeFileSync(file, '{ not json')
    const bad = makeRegistryRestore({ file, key: 'dsh-tools-1', previous: null, writtenBytes: written })
    assert.equal(bad(), true)
    assert.equal(readFileSync(file, 'utf8'), '{ not json')

    writeFileSync(file, '[1,2,3]')
    const arr = makeRegistryRestore({ file, key: 'dsh-tools-1', previous: null, writtenBytes: written })
    assert.equal(arr(), true)
    assert.equal(readFileSync(file, 'utf8'), '[1,2,3]')

    const foreign = JSON.stringify({ mcpServers: { 'someone-else': { command: 'other' } } }, null, 2) + '\n'
    writeFileSync(file, foreign)
    const hook = makeRegistryRestore({ file, key: 'dsh-tools-1', previous: null, writtenBytes: written })
    assert.equal(hook(), true)
    assert.equal(readFileSync(file, 'utf8'), foreign)

    // When our key coexists with a foreign server, only our key is removed.
    const mixed = JSON.stringify({ mcpServers: { 'dsh-tools-1': { command: 'edited' }, 'someone-else': { command: 'other' } } }, null, 2) + '\n'
    writeFileSync(file, mixed)
    const mixedHook = makeRegistryRestore({ file, key: 'dsh-tools-1', previous: null, writtenBytes: written })
    assert.equal(mixedHook(), true)
    const after = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }
    assert.deepEqual(after.mcpServers, { 'someone-else': { command: 'other' } })
  })

  test('writeMcpConfig refuses to overwrite invalid, non-object, or bad-mcpServers roots and leaves them intact', (t) => {
    const dir = tempDir(t)
    const cases: Array<{ name: string; content: string; pattern: RegExp }> = [
      { name: 'invalid-json', content: '{ nope', pattern: /existing file is not valid JSON/ },
      { name: 'array-root', content: '[1,2]', pattern: /existing config root is not a JSON object/ },
      { name: 'null-root', content: 'null', pattern: /existing config root is not a JSON object/ },
      { name: 'bad-mcpServers', content: JSON.stringify({ mcpServers: [] }), pattern: /existing mcpServers is not a JSON object/ },
      { name: 'null-mcpServers', content: JSON.stringify({ mcpServers: null }), pattern: /existing mcpServers is not a JSON object/ },
    ]
    for (const c of cases) {
      const file = join(dir, c.name + '.json')
      writeFileSync(file, c.content)
      const logs: string[] = []
      const restore = writeMcpConfig(file, fakeBridge(), (m) => logs.push(m), false)
      assert.equal(restore(), true, c.name + ': noop restore reports success')
      assert.equal(readFileSync(file, 'utf8'), c.content, c.name + ': file untouched')
      assert.ok(logs.some(l => c.pattern.test(l)), c.name + ': logged refusal: ' + logs.join(' | '))
    }

    // A directory path exercises the non-ENOENT read error branch.
    const blockedFile = join(dir, 'dir-config.json')
    mkdirSync(blockedFile)
    const logs: string[] = []
    const noop = writeMcpConfig(blockedFile, fakeBridge(), (m) => logs.push(m), false)
    assert.equal(noop(), true)
    assert.ok(logs.some(l => /cannot read existing config/.test(l)))
  })

  test('writeMcpConfig succeeds on a fresh file and its restore removes it', (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'fresh.json')
    const bridge = fakeBridge(51001)
    const restore = writeMcpConfig(file, bridge, undefined, false)
    assert.equal(existsSync(file), true)
    const written = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }
    assert.ok(written.mcpServers[mcpServerKey(bridge.port)])
    assert.equal(restore(), true)
    assert.equal(existsSync(file), false)
  })

  test('registerBridgeMcpConfig records no restore hook when the write was refused', (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'refused.json')
    writeFileSync(file, 'not json')
    const bridge = fakeBridge(51002)
    const state = { bridge, restores: [] as Array<() => boolean> }
    registerBridgeMcpConfig(state, file, false)
    assert.deepEqual(state.restores, [])
    assert.equal(readFileSync(file, 'utf8'), 'not json')
  })
})

describe('P1-1: failed restore hooks are kept for retry', () => {
  test('syncBridgeRegistryTargets keeps an entry whose restore fails and drops it once the file is gone', (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'sync.json')
    const bridge = fakeBridge(51003)
    let noteCalls = 0
    bridge.noteToolsChanged = () => { noteCalls += 1 }
    const state: { bridge: FakeBridge | null; restores: Array<() => boolean> } = { bridge, restores: [] }
    registerBridgeMcpConfig(state, file, false)
    assert.equal(noteCalls, 1)
    assert.equal(state.restores.length, 1)

    // Replace the config with a directory so entry.restore() hits a non-ENOENT read error.
    rmSync(file)
    mkdirSync(file)
    syncBridgeRegistryTargets(state, [], false)
    assert.equal(state.restores.length, 1, 'failed restore hook retained')
    assert.equal(noteCalls, 1, 'no accidental unregistration while restore failed')

    rmSync(file, { recursive: true })
    syncBridgeRegistryTargets(state, [], false)
    assert.equal(state.restores.length, 0, 'hook removed after restore succeeds (ENOENT)')
    assert.ok(noteCalls >= 1)
  })

  test('pending standalone schema-doctor hooks are deduplicated per file across failed restores', (t) => {
    const dir = tempDir(t)
    const shim = join(dir, 'shim.mjs')
    writeFileSync(shim, '// shim')
    const file = join(dir, 'mcp_config.json')
    const original = JSON.stringify({ mcpServers: { godot: { command: 'npx', args: ['-y', 'godot-mcp'] } } }, null, 2)
    writeFileSync(file, original)
    const state: { doctorRestores?: Array<() => boolean> } = {}
    const opts = { enabled: true, shimScript: shim, nodeBin: process.execPath, isElectron: false }
    syncStandaloneSchemaDoctor(state, [file], opts)
    assert.equal(state.doctorRestores?.length, 1)

    // A directory path makes the pending hook's read fail with EISDIR (a real I/O error).
    rmSync(file)
    mkdirSync(file)
    syncStandaloneSchemaDoctor(state, [file], opts)
    assert.equal(state.doctorRestores?.length, 1, 'failed hook retained without duplication (enabled pass)')
    syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
    assert.equal(state.doctorRestores?.length, 1, 'failing disable pass reuses the pending hook for the same file')
    syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
    assert.equal(state.doctorRestores?.length, 1, 'repeated failing disable passes never stack duplicate hooks')

    rmSync(file, { recursive: true })
    writeFileSync(file, original)
    syncStandaloneSchemaDoctor(state, [], { ...opts, enabled: false })
    assert.equal(state.doctorRestores?.length, 0, 'hook dropped once the restore succeeds')
    assert.equal(readFileSync(file, 'utf8'), original)
  })

  test('teardownBridgeState retains failed restore and doctor hooks and closes the bridge', async (t) => {
    const dir = tempDir(t)
    void dir
    let closed = 0
    const bridge = fakeBridge(51004)
    bridge.close = async () => { closed += 1 }
    const failedRestore = () => false
    const failedDoctor = () => false
    const state: { bridge: FakeBridge | null; restores: Array<() => boolean>; doctorRestores: Array<() => boolean> } = {
      bridge,
      restores: [failedRestore],
      doctorRestores: [failedDoctor],
    }
    await teardownBridgeState(state)
    assert.equal(closed, 1)
    assert.equal(state.bridge, null)
    assert.deepEqual(state.restores, [failedRestore])
    assert.deepEqual(state.doctorRestores, [failedDoctor])
  })

  test('a failed teardown restore stays pending and is retried by the next bridge generation', async (t) => {
    const dir = tempDir(t)
    const file = join(dir, 'pending.json')
    const bridge1 = fakeBridge(51005)
    const state: {
      bridge: FakeBridge | null
      restores: Array<() => boolean>
      pendingRestores?: PendingRegistryRestore[]
    } = { bridge: bridge1, restores: [] }
    registerBridgeMcpConfig(state, file, false)
    assert.equal(state.restores.length, 1)

    // Count invocations and also list the hook as pending so a single teardown
    // must deduplicate it across `restores` and `pendingRestores`.
    const original = state.restores[0]!
    let calls = 0
    const counted = (): boolean => { calls += 1; return original() }
    state.restores = [counted]
    state.pendingRestores = [{ file, port: bridge1.port, restore: counted }]

    // Replace the config with a directory so restore() fails with a real I/O error.
    rmSync(file)
    mkdirSync(file)
    await teardownBridgeState(state)
    assert.equal(calls, 1, 'restore attempted once per teardown despite duplicate hooks')
    assert.deepEqual(state.restores, [counted])
    assert.equal(state.pendingRestores?.length, 1)
    assert.deepEqual(state.pendingRestores?.[0], { file, port: bridge1.port, restore: counted })

    // ACP-only sync on a new bridge generation retries the pending restore.
    rmSync(file, { recursive: true })
    const bridge2 = fakeBridge(51006)
    let noted = 0
    bridge2.noteToolsChanged = () => { noted += 1 }
    state.bridge = bridge2
    syncBridgeRegistryTargets(state, [], false)
    assert.equal(calls, 2, 'pending restore retried on re-enable')
    assert.equal(state.restores.length, 0)
    assert.equal(state.pendingRestores?.length, 0)
    assert.equal(noted, 1, 'bridge2 notified tools changed after pending restore succeeded')
  })

  test('delayed retryPendingRestores leaves a foreign same-port entry and its tool-state cache intact', async (t) => {
    const dir = tempDir(t)
    const { file, cacheDir } = registryLayout(dir)
    const bridgeA = fakeBridge(51007)
    bridgeA.token = 'tok-A'
    const stateA: {
      bridge: FakeBridge | null
      restores: Array<() => boolean>
      pendingRestores?: PendingRegistryRestore[]
    } = { bridge: bridgeA, restores: [] }
    registerBridgeMcpConfig(stateA, file, false)

    // Host A's teardown fails because the config path is a directory.
    rmSync(file)
    mkdirSync(file)
    await teardownBridgeState(stateA)
    assert.equal(stateA.pendingRestores?.length, 1)
    rmSync(file, { recursive: true })

    // Host B claims the same port key with a different token/PID.
    const bridgeB = fakeBridge(51007)
    bridgeB.token = 'tok-B'
    const bBytes = writeForeignSamePort(file, bridgeB)

    const retried = retryPendingRestores(stateA)
    assert.equal(retried.changed, false, 'foreign entry does not count as our removal')
    assert.equal(stateA.pendingRestores?.length, 0)
    assert.equal(stateA.restores.length, 0)
    assertForeignIntact(file, bBytes, cacheDir)
  })

  test('delayed teardownBridgeState retry leaves a foreign same-port entry and its tool-state cache intact', async (t) => {
    const dir = tempDir(t)
    const { file, cacheDir } = registryLayout(dir)
    const bridgeA = fakeBridge(51007)
    bridgeA.token = 'tok-A'
    const stateA: {
      bridge: FakeBridge | null
      restores: Array<() => boolean>
      pendingRestores?: PendingRegistryRestore[]
    } = { bridge: bridgeA, restores: [] }
    registerBridgeMcpConfig(stateA, file, false)
    rmSync(file)
    mkdirSync(file)
    await teardownBridgeState(stateA)
    assert.equal(stateA.pendingRestores?.length, 1)
    rmSync(file, { recursive: true })

    const bridgeB = fakeBridge(51007)
    bridgeB.token = 'tok-B'
    const bBytes = writeForeignSamePort(file, bridgeB)

    // Second teardown runs with bridge === null and replays the pending hook.
    await teardownBridgeState(stateA)
    assert.equal(stateA.pendingRestores?.length, 0)
    assert.equal(stateA.restores.length, 0)
    assertForeignIntact(file, bBytes, cacheDir)
  })

  test('syncBridgeRegistryTargets retries a failing pending restore for a desired file once per sync', (t) => {
    const dir = tempDir(t)
    const { file } = registryLayout(dir)
    const original = JSON.stringify({ mcpServers: {} }, null, 2) + '\n'
    writeFileSync(file, original)
    const bridge = fakeBridge(51008)
    let calls = 0
    let noted = 0
    bridge.noteToolsChanged = () => { noted += 1 }
    const failing = (): boolean => { calls += 1; return false }
    const state: {
      bridge: FakeBridge | null
      restores: Array<() => boolean>
      pendingRestores?: PendingRegistryRestore[]
    } = {
      bridge,
      restores: [failing],
      pendingRestores: [{ file, port: 51007, restore: failing }],
    }

    syncBridgeRegistryTargets(state, [file], false)
    assert.equal(calls, 1, 'failing pending restore attempted once per sync')
    assert.equal(state.restores.length, 1)
    assert.equal(state.pendingRestores?.length, 1)
    assert.equal(noted, 0)
    assert.equal(readFileSync(file, 'utf8'), original, 'blocked file is not overwritten')

    syncBridgeRegistryTargets(state, [file], false)
    assert.equal(calls, 2, 'one retry per subsequent sync')
    assert.equal(state.pendingRestores?.length, 1)
  })

  test('same-port replacement teardown does not resurrect a prior host token', async (t) => {
    const dir = tempDir(t)
    const { file } = registryLayout(dir)
    const bridgeA = { ...fakeBridge(51007), token: 'tok-A' }
    const stateA: { bridge: FakeBridge | null; restores: Array<() => boolean>; pendingRestores?: PendingRegistryRestore[] } = {
      bridge: bridgeA, restores: [],
    }
    registerBridgeMcpConfig(stateA, file, false)
    const savedA = readFileSync(file, 'utf8')
    // Inject a failed teardown, then restore the readable A entry on disk (as after EBUSY clears).
    rmSync(file)
    mkdirSync(file)
    await teardownBridgeState(stateA)
    assert.equal(stateA.pendingRestores?.length, 1)
    rmSync(file, { recursive: true })
    writeFileSync(file, savedA)

    const bridgeB = { ...fakeBridge(51007), token: 'tok-B' }
    const stateB: { bridge: FakeBridge | null; restores: Array<() => boolean>; pendingRestores?: PendingRegistryRestore[] } = {
      bridge: bridgeB, restores: [],
    }
    registerBridgeMcpConfig(stateB, file, false)
    // Host A retries and drops its hook after seeing Host B.
    const retried = retryPendingRestores(stateA)
    assert.equal(retried.changed, false)
    assert.equal(stateA.pendingRestores?.length, 0)
    // Host B tears down: must remove the file cleanly instead of restoring Host A's dead token.
    await teardownBridgeState(stateB)
    assert.equal(existsSync(file), false, 'stale Host A token must not be resurrected by Host B teardown')
  })

  test('scope-out and teardown with shared cache roots preserve foreign same-port caches', async (t) => {
    const dir = tempDir(t)
    // Both `dir/config/mcp_config.json` and `dir/workspace/.mcp.json` resolve to `dir/antigravity-cli/mcp`.
    const { file, cacheDir } = registryLayout(dir)
    const wsFile = join(dir, 'workspace', '.mcp.json')
    const siblingCfg = join(dir, 'config', 'sibling.json')
    const bridgeA = { ...fakeBridge(51007), token: 'tok-A' }
    const bridgeB = { ...fakeBridge(51007), token: 'tok-B' }

    // 1. Both-scope scope-out (`syncBridgeRegistryTargets([])`) via second file preserves Host B's cache.
    const stateSync: { bridge: FakeBridge | null; restores: Array<() => boolean>; pendingRestores?: PendingRegistryRestore[]; acpToolCacheFiles?: Set<string> } = {
      bridge: bridgeA, restores: [],
    }
    registerBridgeMcpConfig(stateSync, file, false)
    registerBridgeMcpConfig(stateSync, wsFile, false)
    const bBytes = writeForeignSamePort(file, bridgeB)
    syncBridgeRegistryTargets(stateSync, [], false)
    assertForeignIntact(file, bBytes, cacheDir)

    // 2. Scope-out first, then teardown with overlapping acpToolCacheFiles preserves Host B's cache.
    stateSync.acpToolCacheFiles = new Set([wsFile, siblingCfg])
    await teardownBridgeState(stateSync)
    assertForeignIntact(file, bBytes, cacheDir)

    // 3. Both-scope teardown directly when Host B replaced one of the shared-root files preserves Host B's cache.
    const stateTeardown: typeof stateSync = {
      bridge: { ...fakeBridge(51007), token: 'tok-A2' },
      restores: [],
      acpToolCacheFiles: new Set([siblingCfg]),
    }
    registerBridgeMcpConfig(stateTeardown, file, false)
    registerBridgeMcpConfig(stateTeardown, wsFile, false)
    const bBytes2 = writeForeignSamePort(file, bridgeB)
    await teardownBridgeState(stateTeardown)
    assertForeignIntact(file, bBytes2, cacheDir)

    // 4. Overlapping teardowns: first awaits close() while second clears state; shared foreign cache stays intact.
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve })
    const bridgeSlow = { ...fakeBridge(51007), token: 'tok-A3', close: () => closeGate }
    const stateOverlap: typeof stateSync = { bridge: bridgeSlow, restores: [] }
    registerBridgeMcpConfig(stateOverlap, file, false)
    const bBytes3 = writeForeignSamePort(file, bridgeB)
    syncBridgeRegistryTargets(stateOverlap, [], false)
    stateOverlap.acpToolCacheFiles = new Set([wsFile])
    const first = teardownBridgeState(stateOverlap)
    const second = teardownBridgeState(stateOverlap)
    releaseClose()
    await Promise.all([first, second])
    assertForeignIntact(file, bBytes3, cacheDir)
  })
})
