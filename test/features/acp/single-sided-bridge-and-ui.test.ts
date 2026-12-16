// Regression tests for single-sided DSH bridge gating, showOrchestration backend
// guard, ACP-to-CLI fallback guard, /status mcpConfigScope exposure, and UI copy.
import '../../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../../helpers/client-render.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { assertOrchestrationModelAllowed } from '../../../src/common/orchestrator.ts'
import {
  isRestrictedNativeSubagentTool,
  isSingleSidedBridgeActive,
  SINGLE_SIDED_BRIDGE_DISABLED_NOTICE,
} from '../../../src/common/subagent-policy.ts'
import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import {
  bindAcpPermissionBridge,
  createRestrictedToolObserver,
} from '../../../src/features/acp/turn-format.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import { selectSessionAccount } from '../../../src/provider/account-selection.ts'
import { runAgyAttempt } from '../../../src/provider/attempt-outcome.ts'
import { resolveCallContext } from '../../../src/provider/call-context.ts'
import { buildPromptPlan } from '../../../src/provider/prompt.ts'
import { purposePolicy } from '../../../src/provider/purpose-policy.ts'
import { RuntimeControlsSection } from '../../../src/client/sections/RuntimeControlsRows.ts'
import { en } from '../../../src/client/locales/en.ts'
import { es } from '../../../src/client/locales/es.ts'
import { ptBR } from '../../../src/client/locales/ptBR.ts'
import { zh } from '../../../src/client/locales/zh.ts'
import { fakeReq, setup } from '../../transport/http-contract-helpers.ts'

test('singleSidedBridge blocks all unprefixed AGY tools while preserving MCP transports', () => {
  assert.equal(isSingleSidedBridgeActive({ nativeSubagents: false, mcpBridge: true, mcpBridgeScope: 'all' }), true)
  assert.equal(isSingleSidedBridgeActive({ nativeSubagents: false, mcpBridge: true, mcpBridgeScope: 'host-only' }), false)
  assert.equal(isSingleSidedBridgeActive({ nativeSubagents: false, mcpBridge: false, mcpBridgeScope: 'all' }), false)
  assert.equal(isSingleSidedBridgeActive({ nativeSubagents: true, mcpBridge: true, mcpBridgeScope: 'all' }), false)

  for (const blocked of ['read_file', 'write_file', 'edit_file', 'run_command', 'grep_search', 'invoke_subagent', 'manage_task']) {
    assert.equal(isRestrictedNativeSubagentTool(blocked, { singleSidedBridge: true }), true, `${blocked} must be blocked`)
  }
  for (const allowed of ['call_mcp_tool', 'list_resources', 'read_resource', 'mcp_dsh-tools-123_read', 'mcp__dsh__pwsh', '']) {
    assert.equal(isRestrictedNativeSubagentTool(allowed, { singleSidedBridge: true }), false, `${allowed} must stay allowed`)
  }
  // Under host-only / bridge-off, read_file stays allowed so the session is not left without read tools.
  assert.equal(isRestrictedNativeSubagentTool('read_file', { singleSidedBridge: false }), false)
})

test('buildPromptPlan injects single-sided notice and DSH synonym hints when mcpBridgeScope=all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-sided-prompt-'))
  try {
    const cfg = { ...defaultConfig(), nativeSubagents: false, mcpBridge: true, mcpBridgeScope: 'all' as const }
    const baseOpts = {
      messages: [{ role: 'user', content: 'Inspect repo files' }],
      tools: [
        { name: 'read', description: 'Read file', parameters: {} },
        { name: 'pwsh', description: 'Run shell', parameters: {} },
        { name: 'send_message', description: 'Send message', parameters: {} },
      ],
    } as never
    const ctx = resolveCallContext({ options: baseOpts, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
    const plan = await buildPromptPlan({
      bridgeServer: 'dsh-tools-56211-abcdef012345',
      routingTools: (baseOpts as { tools: unknown[] }).tools as never,
      options: baseOpts,
      cfg,
      ctx,
      policy: purposePolicy(ctx),
      account: undefined,
      model: 'gemini-4-hydrogen',
      activeModel: 'gemini-4-hydrogen',
      deps: {
        store: { get: () => undefined, set: () => {}, delete: () => {} } as never,
        getActiveRun: () => undefined,
        recentlyCompactedSessions: { consume: () => undefined } as never,
        deliverContext: async () => '',
      },
    })
    assert.ok(plan.prompt.includes(SINGLE_SIDED_BRIDGE_DISABLED_NOTICE))
    assert.ok(plan.prompt.includes('read instead of AGY read_file/view_file'))
    assert.ok(plan.prompt.includes('pwsh instead of AGY run_command'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createRestrictedToolObserver ignores MCP resource transports and cancels turn on native read_file', () => {
  const events: AgyEvent[] = []
  const cancelled: string[] = []
  const observer = createRestrictedToolObserver(
    { cancelSession: (sid) => { cancelled.push(sid) } },
    'sid-1',
    { append: (ev) => { events.push(ev) } },
    undefined,
    true,
  )
  observer('list_resources')
  observer('read_resource')
  observer('mcp_dsh-tools_read')
  assert.deepEqual(cancelled, [])
  assert.equal(events.length, 0)

  observer('read_file')
  observer('write_file')
  assert.deepEqual(cancelled, ['sid-1'])
  assert.equal(events.length, 1)
  assert.equal(events[0]?.kind, 'step')
  if (events[0]?.kind === 'step') assert.match(events[0].text, /read_file/)
})

test('bindAcpPermissionBridge wires singleSidedBridge denier when nativeSubagents=false and mcpBridgeScope=all', () => {
  let denier: ((toolName: string) => boolean) | undefined
  const unbind = bindAcpPermissionBridge(
    {
      setPermissionHandler: () => () => {},
      setPermissionDenier: (_sid, fn) => { denier = fn; return () => { denier = undefined } },
    },
    'sid-2',
    {
      permissionMode: 'skip',
      sessionKey: 'sess-2',
      signal: undefined,
      isAux: false,
      cfg: { nativeSubagents: false, mcpBridge: true, mcpBridgeScope: 'all' },
    },
    {},
  )
  assert.ok(denier)
  assert.equal(denier('read_file'), true)
  assert.equal(denier('call_mcp_tool'), false)
  assert.equal(denier('mcp_dsh-tools_read'), false)
  unbind()
  assert.equal(denier, undefined)
})

test('assertOrchestrationModelAllowed refuses orchestrator slugs when showOrchestration=false on foreground turns', async () => {
  assert.throws(
    () => assertOrchestrationModelAllowed('gemini-pro-orchestrator-neon', false, false),
    /showOrchestration=false/,
  )
  assert.doesNotThrow(() => assertOrchestrationModelAllowed('gemini-pro-orchestrator-neon', false, true))
  assert.doesNotThrow(() => assertOrchestrationModelAllowed('gemini-4-hydrogen', false, false))
  assert.doesNotThrow(() => assertOrchestrationModelAllowed('gemini-pro-orchestrator-neon', true, false))

  await assert.rejects(
    () => selectSessionAccount({
      deps: { store: { get: () => undefined, set: () => {}, delete: () => {} } as never },
      cfg: { ...defaultConfig(), showOrchestration: false },
      model: 'gemini-pro-orchestrator-neon',
      isAux: false,
      sessionKey: 'sess-orch',
    }),
    /showOrchestration=false/,
  )
})

test('runAgyAttempt fails closed when ACP returns null under mcpBridge=true and mcpConfigScope=acp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-no-silent-cli-'))
  try {
    let released = false
    const gen = runAgyAttempt(
      {
        acquire: async () => () => { released = true },
        runs: new RunRegistry(),
        store: new SessionStore(dir),
        clearInFlightPrompt: () => {},
        registerActiveRun: () => {},
        unregisterActiveRun: () => {},
        isSuperseded: () => false,
        noteNetworkFailure: () => 0,
        clearNetworkStreak: () => {},
        dropFailoverBudget: () => {},
        clearRateLimitFailover: () => {},
        sharesSingleEgress: () => false,
        lastAccountSpawnTime: new Map(),
        minSpawnIntervalMs: 0,
        runAcp: async () => null,
      },
      {
        cfg: { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp' },
        bin: 'agy',
        permissionMode: 'skip',
        sessionKey: 'sess-acp-bridge',
        sessionAccountKey: 'sess-acp-bridge',
        isAux: false,
        account: undefined,
        prompt: 'hello',
        model: 'gemini-4-hydrogen',
        activeModel: 'gemini-4-hydrogen',
        effort: '',
        addDirs: [],
        persistBinding: false,
        binding: undefined,
        messages: [],
        newlySentImageIds: [],
        family: 'google',
        signal: undefined,
        agyOnEvent: undefined,
        workspaceRoot: dir,
        bridgeRoute: 'route-token-1',
      },
    )
    await assert.rejects(async () => {
      while (!(await gen.next()).done) { /* drain notices */ }
    }, /mcpConfigScope="acp"/)
    assert.equal(released, true, 'credential slot must be released on fail-closed error')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runAgyAttempt refuses CLI fallback under mcpBridge=true + mcpConfigScope=acp for no-route, jsonSchema, custom agySettings, and preserves ACP error', async () => {
  const cases: Array<{
    label: string
    overrides: Record<string, unknown>
    runAcp?: (deps: unknown, input: unknown, slot: unknown) => Promise<null>
    expectPattern: RegExp
  }> = [
    {
      label: 'no route with ACP throw',
      overrides: { bridgeRoute: undefined },
      runAcp: async () => { throw new Error('ACP daemon socket closed') },
      expectPattern: /ACP daemon socket closed[\s\S]*mcpConfigScope="acp"/,
    },
    {
      label: 'no route with ACP pre-stream null',
      overrides: { bridgeRoute: undefined },
      runAcp: async (deps) => {
        (deps as { onAcpPreStreamFailure?: (msg: string) => void }).onAcpPreStreamFailure?.('session/new timed out')
        return null
      },
      expectPattern: /session\/new timed out[\s\S]*mcpConfigScope="acp"/,
    },
    {
      label: 'jsonSchema override',
      overrides: { bridgeRoute: 'route-json', jsonSchema: '{"type":"object"}' },
      expectPattern: /jsonSchema[\s\S]*mcpConfigScope="acp"/,
    },
    {
      label: 'custom agySettings override',
      overrides: { bridgeRoute: 'route-settings', agySettings: '{"model":"x"}' },
      expectPattern: /agySettings[\s\S]*mcpConfigScope="acp"/,
    },
    {
      label: 'cli transport override',
      overrides: { bridgeRoute: 'route-cli', transport: 'cli' },
      expectPattern: /transport="cli"[\s\S]*mcpConfigScope="acp"/,
    },
  ]

  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-guard-'))
    try {
      let released = false
      let clearedPrompt = false
      let activeRegistered = false
      const runs = new RunRegistry()
      const gen = runAgyAttempt(
        {
          acquire: async () => () => { released = true },
          runs,
          store: new SessionStore(dir),
          clearInFlightPrompt: () => { clearedPrompt = true },
          registerActiveRun: () => { activeRegistered = true },
          unregisterActiveRun: () => {},
          isSuperseded: () => false,
          noteNetworkFailure: () => 0,
          clearNetworkStreak: () => {},
          dropFailoverBudget: () => {},
          clearRateLimitFailover: () => {},
          sharesSingleEgress: () => false,
          lastAccountSpawnTime: new Map(),
          minSpawnIntervalMs: 0,
          runAcp: (c.runAcp ?? (async () => null)) as never,
        },
        {
          cfg: { ...defaultConfig(), transport: 'acp', mcpBridge: true, mcpConfigScope: 'acp' },
          bin: 'agy',
          permissionMode: 'skip',
          sessionKey: 'sess-guard',
          sessionAccountKey: 'sess-guard',
          isAux: false,
          account: undefined,
          prompt: 'hello',
          model: 'gemini-4-hydrogen',
          activeModel: 'gemini-4-hydrogen',
          effort: '',
          addDirs: [],
          persistBinding: false,
          binding: undefined,
          messages: [],
          newlySentImageIds: [],
          family: 'google',
          signal: undefined,
          agyOnEvent: undefined,
          workspaceRoot: dir,
          ...c.overrides,
        },
      )
      await assert.rejects(async () => {
        while (!(await gen.next()).done) { /* drain notices */ }
      }, c.expectPattern, `${c.label} must fail closed`)
      assert.equal(released, true, `${c.label}: slot must be released`)
      assert.equal(clearedPrompt, true, `${c.label}: in-flight prompt must be cleared`)
      assert.equal(activeRegistered, false, `${c.label}: must not allocate CLI run/spawn`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('/status exposes mcpConfigScope, RuntimeControlsSection renders it, and all locales define keys', async () => {
  const s = setup({ getConfig: () => ({ mcpBridge: true, mcpBridgeScope: 'all', mcpConfigScope: 'acp' }) })
  const statusRes = await s.call('/plugins/agy-link/status', fakeReq('GET', '/'))
  assert.equal(statusRes.status(), 200)
  assert.equal((statusRes.json() as { mcpConfigScope?: string }).mcpConfigScope, 'acp')

  for (const [lang, dict] of Object.entries({ zh, en, es, ptBR }) as Array<[string, Record<string, string>]>) {
    for (const key of [
      'config.mcpConfigScope',
      'config.mcpConfigScopeDesc',
      'config.mcpConfigScopeAcp',
      'config.mcpConfigScopeGlobal',
      'config.mcpConfigScopeWorkspace',
      'config.mcpConfigScopeBoth',
    ]) {
      assert.ok(typeof dict[key] === 'string' && dict[key]!.length > 0, `${lang} missing ${key}`)
    }
  }

  const createElement = (React as { createElement: (c: unknown, p: unknown) => unknown }).createElement
  const t = ((k: string) => (zh as Record<string, string>)[k] ?? k) as never
  const html = renderToStaticMarkup(createElement(RuntimeControlsSection, {
    t,
    status: { mcpBridge: true, mcpBridgeScope: 'all', mcpConfigScope: 'acp', permissionMode: 'skip' },
    loadingAction: null,
    setCfg: async () => {},
  }))
  assert.ok(html.includes(zh['config.mcpConfigScope']))
  assert.ok(html.includes(zh['config.mcpConfigScopeAcp']))
  assert.ok(html.includes(zh['config.mcpConfigScopeGlobal']))
  assert.ok(html.includes(zh['config.mcpConfigScopeWorkspace']))
  assert.ok(html.includes(zh['config.mcpConfigScopeBoth']))
})
