// P1-3: MCP configuration changes tag pooled ACP processes and invalidate cached sessions.
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool, type AcpPoolOptions } from '../../../src/features/acp/pool.ts'
import { mcpProcessTag, mcpServersSignature } from '../../../src/features/acp/session-ops.ts'
import { AcpSessionHandoffError } from '../../../src/features/acp/session-handoff.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import type { BackgroundAttemptSettledInfo } from '../../../src/common/background-types.ts'

const serverA = {
  name: 'dsh-tools-test',
  command: 'node',
  args: ['bridge.mjs'],
  env: [{ name: 'DSH_MCP_ROUTE', value: 'route-a' }, { name: 'DSH_MCP_SERVER_KEY', value: 'server-key' }],
}

test('mcpProcessTag and mcpServersSignature ignore the per-turn route and env ordering', () => {
  const cfg = { mcpBridge: true, mcpConfigScope: 'acp' }
  const tag = mcpProcessTag(cfg, [serverA])
  const rerouted = { ...serverA, env: [{ name: 'DSH_MCP_SERVER_KEY', value: 'server-key' }, { name: 'DSH_MCP_ROUTE', value: 'route-b' }] }
  assert.equal(mcpProcessTag(cfg, [rerouted]), tag)
  assert.notEqual(mcpProcessTag(cfg, [{ ...serverA, name: 'dsh-tools-other' }]), tag)
  assert.notEqual(mcpProcessTag(cfg, [{ ...serverA, args: ['bridge-v2.mjs'] }]), tag)
  assert.notEqual(mcpProcessTag({ mcpBridge: false, mcpConfigScope: 'acp' }, [serverA]), tag)
  assert.notEqual(mcpProcessTag({ mcpBridge: true, mcpConfigScope: 'global' }, [serverA]), tag)
  assert.notEqual(mcpProcessTag(cfg, []), tag)
  assert.equal(mcpServersSignature([]), mcpServersSignature(undefined))
  assert.equal(mcpServersSignature([serverA]), mcpServersSignature([rerouted]))
  assert.notEqual(mcpServersSignature([serverA]), mcpServersSignature([{ ...serverA, args: ['bridge-v2.mjs'] }]))
})

test('pool keys include mcpTag and evictForMcpChange closes all cached processes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-tag-'))
  const closed: number[] = []
  let created = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const proc = new EventEmitter()
      const id = ++created
      Object.assign(proc, {
        isAlive: () => true,
        isBusy: false,
        hasOpenSession: () => false,
        hasExited: () => false,
        lastUsedAt: 0,
        close: () => { closed.push(id) },
      })
      return proc as never
    },
  })
  const acquire = (mcpTag?: string) => pool.acquireProcess({
    bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '',
    ...(mcpTag === undefined ? {} : { mcpTag }),
  })
  try {
    const plain = acquire()
    assert.equal(acquire(), plain)
    const tagA = acquire('tag-a')
    assert.notEqual(tagA, plain)
    assert.equal(acquire('tag-a'), tagA)
    const tagB = acquire('tag-b')
    assert.notEqual(tagB, tagA)
    assert.equal(created, 3)
    assert.equal(pool.evictForMcpChange(), 3)
    assert.deepEqual(closed, [1, 2, 3])
    const fresh = acquire('tag-a')
    assert.notEqual(fresh, tagA)
    assert.equal(created, 4)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

function fakeProcess() {
  const process = new AcpProcess({ bin: 'unused', cwd: '/workspace', permissionMode: 'auto' })
  const requests: Array<{ method: string; params: Record<string, unknown> }> = []
  const confirmed: string[] = []
  let onUpdate: ((update: Record<string, unknown>) => void) | undefined
  process.ensureInitialized = async () => ({})
  process.subscribeSession = (_sid, listener) => {
    onUpdate = listener
    return () => { onUpdate = undefined }
  }
  process.request = async (method, params) => {
    requests.push({ method, params })
    if (method === 'session/resume') throw new Error('resume unsupported')
    if (method === 'session/load') onUpdate?.({ sessionUpdate: 'user_message_chunk' })
    return { sessionId: params.sessionId ?? 'new-id' }
  }
  process.isAlive = () => true
  let confirmClose = true
  process.closeSessionConfirmed = async (sessionId: string) => {
    confirmed.push(sessionId)
    return confirmClose
  }
  return { process, requests, confirmed, failClose: () => { confirmClose = false } }
}

test('ACP closes a cached session before reopening with a changed MCP server set', async () => {
  const { process, requests, confirmed } = fakeProcess()
  try {
    const first = await process.openSession({ cwd: '/workspace', mcpServers: [serverA] })
    assert.equal(first.status, 'created')
    const sid = first.sessionId
    const rerouted = { ...serverA, env: [{ name: 'DSH_MCP_ROUTE', value: 'route-b' }, { name: 'DSH_MCP_SERVER_KEY', value: 'server-key' }] }
    const cached = await process.openSession({ cwd: '/workspace', resumeId: sid, mcpServers: [rerouted] })
    assert.equal(cached.status, 'cached')
    assert.deepEqual(confirmed, [])
    const serverB = { ...serverA, args: ['bridge-v2.mjs'] }
    const reopened = await process.openSession({ cwd: '/workspace', resumeId: sid, mcpServers: [serverB] })
    assert.equal(reopened.status, 'loaded')
    assert.deepEqual(confirmed, [sid])
    const load = requests.find(({ method }) => method === 'session/load')
    assert.deepEqual(load?.params.mcpServers, [serverB])
    const again = await process.openSession({ cwd: '/workspace', resumeId: sid, mcpServers: [serverB] })
    assert.equal(again.status, 'cached')
    assert.equal(requests.filter(({ method }) => method === 'session/load').length, 1)
    assert.deepEqual(confirmed, [sid])
  } finally {
    await process.closeSession('new-id').catch(() => undefined)
  }
})

test('ACP refuses to reuse or reopen a cached session when the stale close is unconfirmed', async () => {
  const { process, failClose } = fakeProcess()
  failClose()
  const first = await process.openSession({ cwd: '/workspace', mcpServers: [serverA] })
  const serverB = { ...serverA, args: ['bridge-v2.mjs'] }
  await assert.rejects(
    process.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: [serverB] }),
    (err: unknown) => err instanceof AcpSessionHandoffError && /could not be closed after an MCP config change/.test(err.message),
  )
})

function fakePoolProc(opts: { alive?: boolean; busy?: boolean; activePrompt?: boolean } = {}) {
  const proc = new EventEmitter()
  const state = { alive: opts.alive ?? true, busy: opts.busy ?? false, activePrompt: opts.activePrompt ?? false, closeCalls: 0 }
  Object.defineProperty(proc, 'isBusy', { get: () => state.busy, configurable: true })
  Object.assign(proc, {
    isAlive: () => state.alive,
    hasActivePrompt: () => state.activePrompt,
    hasOpenSession: () => false,
    hasExited: () => !state.alive,
    lastUsedAt: 0,
    pid: null,
    close: () => { state.closeCalls += 1; state.alive = false },
  })
  return { proc, state }
}

for (const mode of ['activePrompt', 'busy'] as const) {
  test(`evictForMcpChange drains a ${mode} process and closes it once idle`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-busy-drain-'))
    let created: ReturnType<typeof fakePoolProc> | undefined
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: defaultConfig,
      strays: null,
      createProcess: () => {
        created = fakePoolProc(mode === 'busy' ? { busy: true } : { activePrompt: true })
        return created.proc as never
      },
    })
    try {
      pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
      assert.equal(pool.evictForMcpChange(), 1)
      assert.equal(created!.state.closeCalls, 0, 'a busy/active-prompt process must be drained, not closed')
      assert.equal(pool.status().drainingProcesses, 1)
      if (mode === 'busy') created!.state.busy = false
      else created!.state.activePrompt = false
      created!.proc.emit('idle')
      assert.equal(created!.state.closeCalls, 1, 'the drained process closes once its turn finishes')
      assert.equal(pool.status().drainingProcesses, 0)
    } finally {
      pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('evictForMcpChange retains a process guarded by retainOpening until the guard is released', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-opening-'))
  let created: ReturnType<typeof fakePoolProc> | undefined
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      created = fakePoolProc({ alive: false })
      return created.proc as never
    },
  })
  try {
    const proc = pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    const releaseOpening = pool.retainOpening(proc)
    assert.equal(pool.evictForMcpChange(), 1)
    assert.equal(created!.state.closeCalls, 0, 'an opening process is drained, never closed')
    assert.equal(pool.status().drainingProcesses, 1)
    created!.proc.emit('idle')
    assert.equal(pool.status().drainingProcesses, 1, 'a not-yet-spawned opening process must not be dropped')
    assert.equal(created!.state.closeCalls, 0)
    created!.state.alive = true
    releaseOpening()
    assert.equal(created!.state.closeCalls, 1, 'the drained process closes once opening finishes')
    assert.equal(pool.status().drainingProcesses, 0)
    releaseOpening()
    assert.equal(created!.state.closeCalls, 1, 'release is idempotent')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a dead-but-unexited process uses closeSessionConfirmed and rejects an unconfirmed stale close', async () => {
  const { process: proc } = fakeProcess()
  const first = await proc.openSession({ cwd: '/workspace', mcpServers: [serverA] })
  let confirmedCalls = 0
  // fakeProcess() installs a permissive closeSessionConfirmed stub; exercise the real AcpProcess path here.
  const nativeConfirmed = (Object.getPrototypeOf(proc) as Pick<AcpProcess, 'closeSessionConfirmed'>).closeSessionConfirmed.bind(proc)
  proc.closeSessionConfirmed = async (sessionId: string, timeoutMs?: number, signal?: AbortSignal) => {
    confirmedCalls += 1
    return nativeConfirmed(sessionId, timeoutMs, signal)
  }
  proc.isAlive = () => false
  proc.hasExited = () => false
  proc.waitForExit = async () => false
  const serverB = { ...serverA, args: ['bridge-v2.mjs'] }
  await assert.rejects(
    proc.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: [serverB] }),
    (err: unknown) => err instanceof AcpSessionHandoffError && /could not be closed after an MCP config change/.test(err.message),
  )
  assert.equal(confirmedCalls, 1, 'closeSessionConfirmed is invoked even when isAlive() is false')
})

test('mcpProcessTag distinguishes bridge endpoints for disk-scope (global) configs', () => {
  const diskCfg = { mcpBridge: true, mcpConfigScope: 'global' }
  const tagA = mcpProcessTag(diskCfg, [serverA], 'endpoint-a')
  const tagB = mcpProcessTag(diskCfg, [serverA], 'endpoint-b')
  assert.notEqual(tagA, tagB)
  assert.notEqual(tagA, mcpProcessTag(diskCfg, [serverA]))
  assert.equal(mcpProcessTag(diskCfg, [serverA]), mcpProcessTag(diskCfg, [serverA], undefined))
  assert.equal(mcpProcessTag(diskCfg, [serverA], 'endpoint-a'), tagA)
})

test('AcpProcess clears sessionMcpSignatures when the child process closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-mcp-sig-clear-'))
  const script = join(dir, 'acp.mjs')
  writeFileSync(script, 'setTimeout(() => process.exit(0), 30)\n', 'utf8')
  const proc = new AcpProcess({ bin: script, cwd: dir, permissionMode: 'auto', preemptAutoUpdate: false, logDir: dir })
  const signatures = (proc as unknown as { sessionMcpSignatures: Map<string, string> }).sessionMcpSignatures
  signatures.set('sid-1', 'sig-1')
  try {
    const exit = once(proc, 'exit')
    await proc.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 1_000).catch(() => undefined)
    await exit
    assert.equal(signatures.size, 0)
  } finally {
    proc.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

function attemptHarness(
  root: string,
  createProcess: NonNullable<AcpPoolOptions['createProcess']>,
  onSettled?: (info: BackgroundAttemptSettledInfo) => void,
) {
  const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), strays: null, createProcess })
  const deps: AttemptDeps = {
    acquire: async () => () => {}, runs: new RunRegistry(), store: new SessionStore(join(root, 'sessions.json')),
    clearInFlightPrompt: () => {}, registerActiveRun: () => {}, unregisterActiveRun: () => {},
    isSuperseded: () => false, noteNetworkFailure: () => 0, clearNetworkStreak: () => {},
    dropFailoverBudget: () => {}, clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false, lastAccountSpawnTime: new Map(), minSpawnIntervalMs: 0,
    ...(onSettled ? { backgroundObserver: { onAttemptSettled: onSettled } } : {}),
  }
  const input: AttemptInput = {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip', backgroundWakeup: true },
    bin: 'agy', permissionMode: 'skip', sessionKey: 's-cron', sessionAccountKey: 's-cron:acc_2', isAux: false,
    account: { id: 'acc_2', alias: 'second', email: 'sec@example.com', dir: join(root, 'iso'), enabled: true, createdAt: 1, cooldowns: {}, quotas: {} },
    prompt: 'hi', model: 'gemini-4-neon', activeModel: 'gemini-4-neon', effort: '', addDirs: [], persistBinding: false, binding: undefined,
    messages: [], newlySentImageIds: [], family: 'google', sandbox: false, agent: '', workspaceRoot: root, signal: undefined, agyOnEvent: undefined,
  }
  const slot: AttemptSlot = {
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
    releaseOnce: () => {},
  }
  return { pool, deps, input, slot }
}

function fakeAttemptProc(
  runPrompt: (onUpdate: (update: Record<string, unknown>) => void) => Promise<Record<string, unknown>>,
  sid = 'sid-cron',
) {
  const state = { alive: true, opened: false, closeCalls: 0 }
  const proc = {
    pid: 701, logFilePath: null, isAlive: () => state.alive, isBusy: false, hasActivePrompt: () => false,
    hasOpenSession: (id: string) => state.opened && id === sid, sessionCount: 0, lastUsedAt: Date.now(),
    advertisedCommands: [], once: () => {}, hasExited: () => !state.alive, stderrOffset: () => 0, readStderrSince: () => '',
    supportsImageBlocks: false, subscribeSession: () => () => {},
    close: () => { state.closeCalls += 1; state.alive = false },
    openSession: async () => {
      state.opened = true
      return { sessionId: sid, status: 'created' as const, resumeFailed: false }
    },
    prompt: async (opts: { onUpdate: (update: Record<string, unknown>) => void }) => runPrompt(opts.onUpdate),
    cancelSession: () => {}, closeSession: async () => {},
  }
  return { proc: proc as unknown as AcpProcess, state }
}

function fakeUnexitedProc(opts: { alive?: boolean; activePrompt?: boolean } = {}) {
  const state = { alive: opts.alive ?? true, exited: false, activePrompt: opts.activePrompt ?? false, closeCalls: 0, confirmed: 0, cancelled: 0 }
  const proc = new EventEmitter()
  Object.assign(proc, {
    pid: 702, isAlive: () => state.alive, hasExited: () => state.exited, isBusy: false,
    hasActivePrompt: () => state.activePrompt, lastUsedAt: 0, sessionCount: 1,
    hasOpenSession: (id: string) => id === 'sid-dead',
    cancelSession: () => { state.cancelled += 1 },
    closeSessionConfirmed: async () => { state.confirmed += 1; return true },
    waitForExit: async () => state.exited,
    close: () => { state.closeCalls += 1; state.alive = false; state.exited = true },
  })
  return { proc: proc as unknown as AcpProcess, state }
}

test('Finding 1: an opening guard holds through cron settlement and releases after the settled observer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finding1-'))
  let pool!: AcpSessionPool
  let releaseCalls = 0, guardReleased = false, settled = 0
  let evicted = -1, drainingMid = -1
  let observed: { guardReleased: boolean; draining: number; closes: number; acpProcess: unknown } | undefined
  const { proc, state } = fakeAttemptProc(async (onUpdate) => {
    onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-cron', name: 'schedule', status: 'completed', rawInput: { CronExpression: '* * * * *' } })
    evicted = pool.evictForMcpChange()
    drainingMid = pool.status().drainingProcesses
    onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cron armed.' } })
    return { stopReason: 'end_turn' }
  })
  const h = attemptHarness(dir, () => proc, (info) => {
    settled += 1
    observed = { guardReleased, draining: pool.status().drainingProcesses, closes: state.closeCalls, acpProcess: info.acpProcess }
  })
  pool = h.pool
  try {
    const realRetain = pool.retainOpening.bind(pool)
    pool.retainOpening = (p) => {
      const release = realRetain(p)
      return () => { guardReleased = true; releaseCalls += 1; release() }
    }
    const rec = await runAcpAttempt(pool, h.deps, h.input, h.slot)
    assert.ok(rec)
    const deadline = Date.now() + 3_000
    while (settled === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    assert.equal(settled, 1)
    assert.equal(evicted, 1, 'mid-turn eviction targets the streaming process')
    assert.equal(drainingMid, 1, 'it is drained, not closed, while the turn streams')
    assert.deepEqual(observed, { guardReleased: false, draining: 1, closes: 0, acpProcess: proc },
      'the guard stays held through noteAttemptSettled and the settled observer')
    assert.equal(releaseCalls, 1, 'the guard is released exactly once')
    assert.equal(state.closeCalls, 0, 'the cron-protected process survives settlement')
    assert.equal(pool.isSessionProtected('sid-cron'), true)
    assert.equal(pool.status().drainingProcesses, 1)
    assert.equal(rec.isSettled, true)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Finding 1: the empty-turn fallback releases the opening guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finding1-fallback-'))
  let releaseCalls = 0, settled = 0
  const { proc, state } = fakeAttemptProc(async () => ({ stopReason: 'end_turn' }))
  const h = attemptHarness(dir, () => proc, () => { settled += 1 })
  try {
    const realRetain = h.pool.retainOpening.bind(h.pool)
    h.pool.retainOpening = (p) => { const release = realRetain(p); return () => { releaseCalls += 1; release() } }
    const rec = await runAcpAttempt(h.pool, h.deps, h.input, h.slot)
    assert.equal(rec, null, 'an empty turn retires the process and falls back')
    assert.equal(releaseCalls, 1, 'the fallback path releases the guard')
    assert.equal(settled, 0)
    assert.equal(state.closeCalls, 1)
    assert.equal(h.pool.status().drainingProcesses, 0)
  } finally {
    h.pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Finding 2: a replacement acquired while an opening peer is dead still drains and closes both', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finding2-replace-'))
  const created: Array<ReturnType<typeof fakePoolProc>> = []
  const pool = new AcpSessionPool({
    bin: () => 'agy', cfg: defaultConfig, strays: null,
    createProcess: () => { const f = fakePoolProc({ alive: false }); created.push(f); return f.proc as never },
  })
  const req = { bin: 'agy', cwd: dir, mode: 'auto' as const, sandbox: false, agent: '' }
  try {
    const old = pool.acquireProcess(req)
    const release = pool.retainOpening(old)
    const replacement = pool.acquireProcess(req)
    assert.notEqual(replacement, old, 'a replacement is created while the old opening process is drained')
    assert.equal(created.length, 2)
    created[0]!.state.alive = true
    created[1]!.state.alive = true
    assert.equal(pool.status().drainingProcesses, 1, 'the old process is kept draining, not dropped')
    assert.equal(pool.evictForMcpChange(), 1, 'the idle replacement is evicted')
    assert.equal(created[1]!.state.closeCalls, 1)
    assert.equal(created[0]!.state.closeCalls, 0, 'the old process stays protected while opening')
    release()
    assert.equal(created[0]!.state.closeCalls, 1, 'releasing the guard closes the drained old process')
    pool.dispose()
    assert.equal(created.length, 2)
    assert.equal(created[0]!.state.closeCalls, 1)
    assert.equal(created[1]!.state.closeCalls, 1)
    assert.equal(pool.status().drainingProcesses, 0)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Finding 2: capacity eviction and idle sweep skip opening guards, including unspawned and async rechecks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finding2-evict-'))
  try {
    for (const alive of [true, false]) {
      const created: Array<ReturnType<typeof fakePoolProc>> = []
      const pool = new AcpSessionPool({
        bin: () => 'agy', cfg: defaultConfig, strays: null, maxProcesses: 1,
        createProcess: () => { const f = fakePoolProc({ alive }); created.push(f); return f.proc as never },
      })
      try {
        pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '', accountId: 'a' })
        const release = pool.retainOpening(created[0]!.proc as unknown as AcpProcess)
        pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '', accountId: 'b' })
        assert.equal(created.length, 2, `alive=${alive}: capacity is exceeded rather than closing a guarded process`)
        assert.equal(created[0]!.state.closeCalls, 0, `alive=${alive}: the guarded process is not the capacity victim`)
        release()
      } finally { pool.dispose() }
    }
    const unspawned = fakePoolProc({ alive: false })
    const idlePool = new AcpSessionPool({
      bin: () => 'agy', cfg: defaultConfig, strays: null, idleTtlMs: 0,
      createProcess: () => unspawned.proc as never,
    })
    try {
      const p = idlePool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
      const release = idlePool.retainOpening(p)
      idlePool.evictIdle(Date.now())
      assert.equal(unspawned.state.closeCalls, 0, 'an unspawned opening process is not deleted as idle')
      release()
      idlePool.evictIdle(Date.now())
      assert.equal(unspawned.state.closeCalls, 1, 'once the guard is gone the unspawned process is evicted')
    } finally { idlePool.dispose() }
    let resolveTable!: (rows: never[]) => void
    const table = new Promise<never[]>((resolve) => { resolveTable = resolve })
    let asyncReads = 0
    const delayed = fakePoolProc({ alive: true })
    const asyncPool = new AcpSessionPool({
      bin: () => 'agy', cfg: defaultConfig, idleTtlMs: 0,
      strays: { list: () => [], listAsync: () => { asyncReads += 1; return table }, kill: () => {} },
      createProcess: () => delayed.proc as never,
    })
    try {
      const p = asyncPool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
      asyncPool.evictIdle(Date.now())
      assert.ok(asyncReads >= 1, 'the idle sweep started the async table probe')
      const release = asyncPool.retainOpening(p)
      resolveTable([])
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(delayed.state.closeCalls, 0, 'the delayed recheck sees the opening guard and keeps the process')
      release()
    } finally { asyncPool.dispose() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Finding 3: dead-but-unexited session holders stay reachable through terminating', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finding3-'))
  const old = fakeUnexitedProc({ alive: false })
  const fresh = fakePoolProc({ alive: true })
  let calls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy', cfg: defaultConfig, strays: null,
    createProcess: () => (++calls === 1 ? old.proc : fresh.proc) as never,
  })
  const req = { bin: 'agy', cwd: dir, mode: 'auto' as const, sandbox: false, agent: '' }
  try {
    pool.acquireProcess(req)
    assert.equal(pool.acquireProcess(req), fresh.proc)
    assert.equal(await pool.releaseSessionOwnership('sid-dead'), 1, 'same-key replacement keeps the dead holder discoverable')
    assert.equal(old.state.confirmed, 1)
  } finally { pool.dispose() }
  const drained = fakeUnexitedProc({ alive: true, activePrompt: true })
  const pool2 = new AcpSessionPool({ bin: () => 'agy', cfg: defaultConfig, strays: null, createProcess: () => drained.proc as never })
  try {
    pool2.acquireProcess(req)
    assert.equal(pool2.evictForMcpChange(), 1)
    assert.equal(pool2.status().drainingProcesses, 1)
    drained.state.alive = false
    drained.state.activePrompt = false
    drained.proc.emit('idle')
    assert.equal(pool2.status().drainingProcesses, 0)
    assert.equal(await pool2.releaseSessionOwnership('sid-dead'), 1, 'drain cleanup moves the dead holder to terminating')
    assert.equal(drained.state.confirmed, 1)
  } finally {
    pool2.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('drain deadline force-closes an orphaned isBusy process once hasActivePrompt is false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-drain-orphan-busy-'))
  const proc = fakePoolProc({ alive: true, busy: true, activePrompt: true })
  const expired: string[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => ({ ...defaultConfig(), backgroundWakeupTtlMinutes: 1 }),
    strays: null,
    onDrainExpired: (info) => { expired.push(info.reason) },
    createProcess: () => proc.proc as never,
  })
  try {
    const p = pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    pool.retireProcess(p, 'timeout')
    assert.equal(pool.status().drainingProcesses, 1)
    assert.equal(proc.state.closeCalls, 0)
    // Sibling / foreground prompt ends, leaving an orphaned session/prompt RPC (isBusy=true, hasActivePrompt=false).
    proc.state.activePrompt = false
    pool.evictIdle(Date.now() + 2 * 60_000)
    assert.equal(proc.state.closeCalls, 1, 'deadline expiry must force-close once hasActivePrompt is false')
    assert.equal(pool.status().drainingProcesses, 0)
    assert.deepEqual(expired, ['timeout'])
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
