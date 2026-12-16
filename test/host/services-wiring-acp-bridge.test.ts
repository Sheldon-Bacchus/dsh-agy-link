// P2-2: acp-scope MCP bridge requests fail closed when the bridge is unavailable.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { AgyAdapter } from '../../src/host/adapter.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { mcpServerKey, type BridgeRegistryState } from '../../src/host/mcp-bridge.ts'
import { RunRegistry } from '../../src/host/run-registry.ts'
import { SessionStore } from '../../src/host/sessions.ts'
import { createAgyAdapterForHost } from '../../src/host/services-wiring.ts'
import { tryRunAcpAttempt } from '../../src/provider/attempt-acp-gate.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../src/provider/attempt.ts'
import type { AgyAdapterDeps } from '../../src/provider/adapter-contract.ts'

function adapterWithBridge(bridge: BridgeRegistryState['bridge']): AgyAdapter {
  const bridgeState: BridgeRegistryState = { bridge, restores: [], log: () => {} }
  return createAgyAdapterForHost({
    getConfig: () => ({ ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp' }) as PluginConfig,
    log: () => {},
    pool: { setCatalog() {} } as never,
    catalog: {} as never,
    effortUnsupported: () => [],
    onEffortUnsupported: () => {},
    bridgeState,
    bridgeSteps: new BridgeSteps(),
    webServerPort: { current: 0 },
  } as never)
}

function acpBridgeInput(): AttemptInput {
  const cfg = { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp' }
  return { cfg, transport: 'acp', prompt: 'hello', sessionKey: 'sess-wiring-acp', isAux: false, activeModel: 'gemini-4-hydrogen' } as unknown as AttemptInput
}

function adapterDepsOf(adapter: AgyAdapter): AgyAdapterDeps {
  return (adapter as unknown as { deps: AgyAdapterDeps }).deps
}

test('acp-scope bridge requirement fails closed when the MCP bridge is down', async () => {
  const adapterDeps = adapterDepsOf(adapterWithBridge(null))
  const input = acpBridgeInput()
  let released = 0
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot

  const directReasons: string[] = []
  const direct = await adapterDeps.runAcp!(
    { onAcpPreStreamFailure: (reason: string) => { directReasons.push(reason) } } as unknown as AttemptDeps,
    input,
    slot,
  )
  assert.equal(direct, null)
  assert.equal(directReasons.length, 1)
  assert.match(directReasons[0]!, /ACP MCP server injection unavailable/)
  assert.match(directReasons[0]!, /the MCP bridge is not running/)
  assert.equal(released, 0)

  const reasons: string[] = []
  const gateDeps = {
    ...adapterDeps,
    clearInFlightPrompt() {},
    onAcpPreStreamFailure: (reason: string) => { reasons.push(reason) },
  } as unknown as AttemptDeps
  await assert.rejects(tryRunAcpAttempt(gateDeps, input, input, slot), (err: unknown) => {
    assert.ok(err instanceof LlmError)
    assert.match(err.message, /ACP MCP server injection unavailable/)
    assert.match(err.message, /refusing silent fallback to CLI -p/)
    return true
  })
  assert.equal(released, 1)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0]!, /the MCP bridge is not running/)
})

test('acp-scope bridge requirement fails closed when no bridge route is bound', async () => {
  const fakeBridge = { port: 43210, token: 'tok' } as never
  const adapterDeps = adapterDepsOf(adapterWithBridge(fakeBridge))
  const input = acpBridgeInput()
  let released = 0
  const slot = { releaseOnce() { released++ } } as unknown as AttemptSlot
  const reasons: string[] = []
  const gateDeps = {
    ...adapterDeps,
    clearInFlightPrompt() {},
    onAcpPreStreamFailure: (reason: string) => { reasons.push(reason) },
  } as unknown as AttemptDeps
  await assert.rejects(tryRunAcpAttempt(gateDeps, input, input, slot), (err: unknown) => {
    assert.ok(err instanceof LlmError)
    assert.match(err.message, /ACP MCP server injection unavailable \(no bridge route is bound to this step\)/)
    assert.match(err.message, /refusing silent fallback to CLI -p/)
    return true
  })
  assert.equal(released, 1)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0]!, /no bridge route is bound to this step/)
})

test('hostOwnsMcpApproval resolves live bridgeSteps route instead of stale snapshot after lease close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wiring-approval-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const bridgeSteps = new BridgeSteps()
  const ac = new AbortController()
  const agent = { session: { id: 'sess-wiring-acp' } }
  const schemas = [{ name: 'subagent', description: 'subagent', parameters: { type: 'object', properties: {} } }]
  bridgeSteps.capture({ agent, signal: ac.signal, toolSet: { view: () => new Map([['subagent', {}]]) } })
  const lease1 = bridgeSteps.enter(agent, { tools: schemas, signal: ac.signal, sessionId: 'sess-wiring-acp', purpose: 'chat' })!
  const route = lease1.bind('k-1')
  // Hold + handoff so lease1 is closed with keepStepAlive: true (old snapshot signal stays un-aborted).
  lease1.hold(new Promise(() => {}))
  const lease2 = bridgeSteps.enter(agent, { tools: schemas, signal: ac.signal, sessionId: 'sess-wiring-acp', purpose: 'chat' })!
  assert.equal(lease2.bind('k-1'), route)

  let permissionHandler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined
  let approvalCalls = 0
  const fakeBridge = { port: 43211, token: 'tok', url: 'http://127.0.0.1:43211', bridgeScript: '/unused/bridge.mjs', noteToolsChanged() {} } as never
  const cfg = { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp', mcpBridgeScope: 'host-only', mcpUseHostToolPolicy: true } as PluginConfig
  const fakeProc = Object.assign(new EventEmitter(), {
    pid: 901, logFilePath: null, isAlive: () => true, isBusy: false, hasActivePrompt: () => false,
    hasOpenSession: () => false, sessionCount: 0, lastUsedAt: Date.now(), advertisedCommands: [],
    stderrOffset: () => 0, readStderrSince: () => '', supportsImageBlocks: false,
    openSession: async () => ({ sessionId: 'sid-wiring-1', status: 'created' as const, resumeFailed: false }),
    setPermissionHandler: (_sid: string, fn: (params: Record<string, unknown>) => Promise<unknown>) => {
      permissionHandler = fn
      return () => {}
    },
    prompt: async (opts: { onUpdate: (u: Record<string, unknown>) => void }) => {
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return { stopReason: 'end_turn' }
    },
    cancelSession: () => {},
    closeSession: async () => {},
    close: () => {},
  })
  const acpPool = {
    setCatalog() {},
    acquireProcess: () => fakeProc,
    isSessionProtected: () => false,
    retainOpening: () => () => {},
    discardProcess: () => {},
    retireProcess: () => {},
  }
  const adapter = createAgyAdapterForHost({
    ctx: {
      get: (name: string) => name === 'approval'
        ? { request: async () => { approvalCalls += 1; return 'rejected' as const } }
        : name === 'agents' ? { get: () => agent } : undefined,
    } as never,
    getConfig: () => cfg,
    log: () => {},
    pool: { setCatalog() {} } as never,
    catalog: { ingestAcpModels() {} } as never,
    effortUnsupported: () => [],
    onEffortUnsupported: () => {},
    bridgeState: { bridge: fakeBridge, restores: [], log: () => {} },
    bridgeSteps,
    webServerPort: { current: 0 },
    acpPool: acpPool as never,
    onRun: () => {},
  } as never)

  try {
    const adapterDeps = adapterDepsOf(adapter)
    const input = {
      cfg, transport: 'acp', bin: 'agy', permissionMode: 'auto', prompt: 'hello',
      sessionKey: 'sess-wiring-acp', sessionAccountKey: 'sess-wiring-acp:primary',
      isAux: false, activeModel: 'gemini-4-hydrogen', model: 'gemini-4-hydrogen',
      effort: '', addDirs: [], persistBinding: false, binding: undefined, messages: [],
      newlySentImageIds: [], family: 'google', sandbox: false, agent: '', workspaceRoot: dir,
      bridgeRoute: route, signal: undefined, agyOnEvent: undefined,
    } as unknown as AttemptInput
    const attemptDeps = {
      acquire: async () => () => {}, runs: new RunRegistry(), store,
      clearInFlightPrompt: () => {}, registerActiveRun: () => {}, unregisterActiveRun: () => {},
      isSuperseded: () => false, noteNetworkFailure: () => 0, clearNetworkStreak: () => {},
      dropFailoverBudget: () => {}, clearRateLimitFailover: () => {}, sharesSingleEgress: () => false,
      lastAccountSpawnTime: new Map(), minSpawnIntervalMs: 0,
      onAcpPreStreamFailure: (reason: string) => { assert.fail('unexpected pre-stream failure: ' + reason) },
    } as unknown as AttemptDeps
    const slot = { armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }), releaseOnce: () => {} } as unknown as AttemptSlot

    const rec = await adapterDeps.runAcp!(attemptDeps, input, slot)
    assert.ok(rec)
    assert.ok(permissionHandler, 'permission handler was registered')
    const serverName = mcpServerKey(43211, 'sess-wiring-acp')
    const permReq = {
      toolCall: { toolCallId: 'tc-1', name: `mcp_${serverName}_subagent`, title: 'subagent' },
      options: [{ kind: 'allow_once', optionId: 'allow-1' }, { kind: 'reject_once', optionId: 'reject-1' }],
    }
    const whileLive = await permissionHandler!(permReq)
    assert.deepEqual(whileLive, { outcome: 'selected', optionId: 'allow-1' })
    assert.equal(approvalCalls, 0)

    lease2.close()
    assert.equal(bridgeSteps.resolve(route), undefined)
    const afterClose = await permissionHandler!(permReq)
    assert.deepEqual(afterClose, { outcome: 'selected', optionId: 'reject-1' })
    assert.equal(approvalCalls, 1, 'after lease closes, live resolve returns undefined so host approval runs')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
