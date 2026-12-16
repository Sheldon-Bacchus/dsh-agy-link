import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { bridgeAllows, WAIT_AGENT_MAX_TIMEOUT_MS } from '../../src/common/bridge-tools.ts'
import { resolveConfig } from '../../src/common/config.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { bridgeToolboxInnerTool, clampBridgeToolArgs, executeBridgeToolCall } from '../../src/host/mcp-bridge-dispatch.ts'
import { ToolChangeHub } from '../../src/host/tool-change-hub.ts'
import { resolveCallContext } from '../../src/provider/call-context.ts'
import { buildPromptPlan } from '../../src/provider/prompt.ts'
import { purposePolicy } from '../../src/provider/purpose-policy.ts'
import { fakeReq, invoke, setup } from '../transport/http-contract-helpers.ts'

describe('wait_agent bridge filtering and timeout_ms clamping', () => {
  test('bridgeAllows hides wait_agent by default unless mcpHideWaitAgent=false or explicitly allowlisted', () => {
    assert.equal(bridgeAllows('all', '')('wait_agent'), false)
    assert.equal(bridgeAllows('host-only', '')('wait_agent'), false)
    assert.equal(bridgeAllows('all', '', { hideWaitAgent: true })('wait_agent'), false)
    assert.equal(bridgeAllows('all', '', { hideWaitAgent: false })('wait_agent'), true)
    assert.equal(bridgeAllows('all', 'subagent,wait_agent', { hideWaitAgent: true })('wait_agent'), true)
    assert.equal(bridgeAllows('all', '')('subagent'), true)
  })

  test('config defaults mcpHideWaitAgent=true, honors env override, and is settable via /config', async () => {
    assert.equal(defaultConfig().mcpHideWaitAgent, true)
    assert.equal(resolveConfig({}, { DSH_AGY_MCP_HIDE_WAIT_AGENT: 'false' }, {}).mcpHideWaitAgent, false)

    const s = setup()
    const route = s.route('/plugins/agy-link/config')
    const res = await invoke(route, fakeReq('POST', '/', { key: 'mcpHideWaitAgent', value: false }))
    assert.equal(res.status(), 200)
    const bad = await invoke(route, fakeReq('POST', '/', { key: 'mcpHideWaitAgent', value: 'yes' }))
    assert.equal(bad.status(), 400)
  })

  test('mcp-bridge hides wait_agent by default across PTC /tools and rejects /call with 403', async (t) => {
    const steps = new BridgeSteps()
    const executed: string[] = []
    const schemas = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'wait_agent', description: 'Wait', parameters: { type: 'object', properties: { timeout_ms: { type: 'integer', maximum: 3_600_000 } } } },
    ]
    const bridge = await startMcpBridge({
      bridgeScript: '/unused/bridge.mjs',
      allowlist: () => '',
      resolveStep: (k) => steps.resolve(k),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => {
          executed.push(calls[0]!.name)
          return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
        },
      }),
    })
    t.after(() => bridge.close())

    const agent = { session: { id: 'sess-wait-1' } }
    const signal = new AbortController().signal
    steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map(s => [s.name, s])) } })
    const lease = steps.enter(agent, { signal, sessionId: 'sess-wait-1', tools: [{ name: 'run_code', description: 'PTC', parameters: { type: 'object' } }] })!
    const routeToken = lease.bind('acc-1')
    t.after(() => lease.close())

    const toolsRes = await fetch(bridge.url + '/tools', {
      headers: { Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
    })
    const toolsBody = (await toolsRes.json()) as { tools: Array<{ dshName: string }> }
    assert.deepEqual(toolsBody.tools.map(x => x.dshName), ['read'])

    const callRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'wait_agent', arguments: { timeout_ms: 600_000 } }),
    })
    assert.equal(callRes.status, 403)
    assert.deepEqual(executed, [])
  })

  test('when wait_agent is exposed, /tools clamps schema and /call clamps timeout_ms <= 105000 (direct, PTC, and toolbox)', async (t) => {
    const steps = new BridgeSteps()
    const dispatched: Array<{ name: string; args: unknown }> = []
    let hideWait = false
    const schemas = [
      { name: 'wait_agent', description: 'Wait for subagent.', parameters: { type: 'object', properties: { agent: { type: 'string' }, timeout_ms: { type: 'integer', maximum: 3_600_000, default: 300_000 } } } },
      { name: 'toolbox', description: 'Toolbox', parameters: { type: 'object', properties: { action: { type: 'string' }, tool: { type: 'string' }, arguments: { description: 'Only for action call: the argument object that tool declares.' } } } },
    ]
    const bridge = await startMcpBridge({
      bridgeScript: '/unused/bridge.mjs',
      allowlist: () => '',
      hideWaitAgent: () => hideWait,
      resolveStep: (k) => steps.resolve(k),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => {
          const c = calls[0]!
          dispatched.push({ name: c.name, args: JSON.parse(c.arguments) })
          return { results: [{ callId: c.id, result: { content: [{ type: 'text', text: 'done' }] } }] }
        },
      }),
    })
    t.after(() => bridge.close())

    const agent = { session: { id: 'sess-wait-2' } }
    const signal = new AbortController().signal
    steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map(s => [s.name, s])) } })
    const lease = steps.enter(agent, { signal, sessionId: 'sess-wait-2', tools: [{ name: 'run_code', description: 'PTC JS', parameters: { type: 'object' } }] })!
    const routeToken = lease.bind('acc-1')
    t.after(() => lease.close())

    const toolsRes = await fetch(bridge.url + '/tools', {
      headers: { Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
    })
    const toolsBody = (await toolsRes.json()) as { tools: Array<{ dshName: string; description: string; inputSchema: { properties: Record<string, Record<string, unknown>> } }> }
    const waitTool = toolsBody.tools.find(x => x.dshName === 'wait_agent')
    assert.ok(waitTool)
    assert.equal(waitTool.inputSchema.properties.timeout_ms?.maximum, WAIT_AGENT_MAX_TIMEOUT_MS)
    assert.equal(waitTool.inputSchema.properties.timeout_ms?.default, WAIT_AGENT_MAX_TIMEOUT_MS)
    assert.match(waitTool.description, /自动唤醒/)
    const tbTool = toolsBody.tools.find(x => x.dshName === 'toolbox')
    assert.equal(tbTool?.inputSchema.properties.arguments?.type, 'object')

    // PTC-wrapped call to wait_agent clamps timeout_ms inside generated run_code program.
    const ptcCall = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'wait_agent', arguments: { agent: 'sub-1', timeout_ms: 900_000 } }),
    })
    assert.equal(ptcCall.status, 200)
    assert.equal(dispatched[0]?.name, 'run_code')
    const code = (dispatched[0]?.args as { code: string }).code
    assert.match(code, /105000/)
    assert.doesNotMatch(code, /900000/)

    // Direct / helper clamping also handles smaller values and toolbox wrapper calls.
    assert.deepEqual(clampBridgeToolArgs('wait_agent', { agent: 'a', timeout_ms: 30_000 }), { agent: 'a', timeout_ms: 30_000 })
    assert.deepEqual(clampBridgeToolArgs('wait_agent', { agent: 'a', timeout_ms: '300000' }), { agent: 'a', timeout_ms: 105_000 })
    assert.deepEqual(
      clampBridgeToolArgs('toolbox', { action: 'call', tool: 'wait_agent', arguments: { timeout_ms: 500_000 } }),
      { action: 'call', tool: 'wait_agent', arguments: { timeout_ms: 105_000 } },
    )
    hideWait = true
  })

  test('buildPromptPlan omits wait_agent from bridge hints when mcpHideWaitAgent=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-wait-prompt-'))
    try {
      const cfg = { ...defaultConfig(), mcpBridge: true, mcpBridgeScope: 'host-only' as const, mcpHideWaitAgent: true }
      const baseOpts = {
        messages: [{ role: 'user', content: 'Check agents' }],
        tools: [
          { name: 'wait_agent', description: 'Wait', parameters: {} },
          { name: 'send_message', description: 'Send', parameters: {} },
        ],
      } as never
      const ctx = resolveCallContext({ options: baseOpts, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
      const plan = await buildPromptPlan({
        bridgeServer: 'dsh-tools-1234',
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
      assert.ok(plan.prompt.includes('send_message'))
      assert.equal(plan.prompt.includes('wait_agent'), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('toolbox inner tool policy enforcement', () => {
  test('clampBridgeToolArgs trims padded toolbox action/tool and bridgeToolboxInnerTool reports the inner tool', () => {
    assert.equal(bridgeToolboxInnerTool('toolbox', { action: ' call ', tool: ' read ' }), 'read')
    assert.equal(bridgeToolboxInnerTool('toolbox', { action: 'add', tool: 'read' }), null)
    assert.equal(bridgeToolboxInnerTool('toolbox', { action: 'call', tool: '   ' }), null)
    assert.equal(bridgeToolboxInnerTool('other', { action: 'call', tool: 'read' }), null)
    assert.deepEqual(
      clampBridgeToolArgs('toolbox', { action: ' call ', tool: ' wait_agent ', arguments: { timeout_ms: 500_000 } }),
      { action: 'call', tool: 'wait_agent', arguments: { timeout_ms: 105_000 } },
    )
  })

  test('executeBridgeToolCall rejects a padded toolbox call to a disallowed inner tool with 403 before executing', async () => {
    let executed = 0
    const audits: string[] = []
    const outcome = await executeBridgeToolCall({
      svc: {
        schemas: () => [],
        execute: async () => { executed += 1; return { results: [] } },
      },
      dshName: 'toolbox',
      args: { action: ' call ', tool: ' wait_agent ', arguments: { timeout_ms: 1_000 } },
      callId: 'c-1',
      initialStep: undefined,
      agent: {},
      isPtc: false,
      allows: (name: string) => name !== 'wait_agent',
      res: {},
      clientSignal: new AbortController().signal,
      toolChanges: new ToolChangeHub(),
      audit: (line: string) => { audits.push(line) },
    } as never)
    assert.equal(outcome.status, 403)
    assert.deepEqual(outcome.body, { error: 'tool not allowed' })
    assert.equal(executed, 0)
    assert.ok(audits.includes('denied: toolbox inner tool not allowed'))
  })

  test('POST /call rejects padded toolbox action/tool targeting hidden wait_agent and allows padded toolbox→read', async (t) => {
    const steps = new BridgeSteps()
    const executed: string[] = []
    let hideWait = true
    const schemas = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'wait_agent', description: 'Wait', parameters: { type: 'object', properties: { timeout_ms: { type: 'integer' } } } },
      { name: 'toolbox', description: 'Toolbox', parameters: { type: 'object', properties: { action: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } } } },
    ]
    const bridge = await startMcpBridge({
      bridgeScript: '/unused/bridge.mjs',
      allowlist: () => '',
      hideWaitAgent: () => hideWait,
      resolveStep: (k) => steps.resolve(k),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => {
          executed.push(calls[0]!.name)
          return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
        },
      }),
    })
    t.after(() => bridge.close())
    const agent = { session: { id: 'sess-toolbox-policy' } }
    const signal = new AbortController().signal
    steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map(s => [s.name, s])) } })
    const lease = steps.enter(agent, { signal, sessionId: 'sess-toolbox-policy', tools: [{ name: 'run_code', description: 'PTC', parameters: { type: 'object' } }] })!
    const routeToken = lease.bind('acc-1')
    t.after(() => lease.close())
    const call = (args: Record<string, unknown>) => fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'toolbox', arguments: args }),
    })
    const denied = await call({ action: ' call ', tool: ' wait_agent ', arguments: { timeout_ms: 1_000 } })
    assert.equal(denied.status, 403)
    assert.deepEqual(await denied.json(), { error: 'tool not allowed' })
    assert.deepEqual(executed, [])
    hideWait = false
    const allowed = await call({ action: ' call ', tool: ' read ', arguments: { path: 'x' } })
    assert.equal(allowed.status, 200)
    assert.deepEqual(executed, ['run_code'])
  })

  test('executeBridgeToolCall denies the deferred retry when wait_agent policy flips during activation', async () => {
    let allowWait = true
    const calls: string[] = []
    const audits: string[] = []
    const schemas = [
      { name: 'toolbox', description: 'Toolbox', parameters: { type: 'object', properties: { action: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'object' } } } },
      { name: 'wait_agent', description: 'Wait', parameters: { type: 'object', properties: { timeout_ms: { type: 'integer' } } } },
      { name: 'defer_execute_tool', description: 'Activate a deferred tool', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    ]
    const outcome = await executeBridgeToolCall({
      svc: {
        schemas: () => schemas,
        execute: async ({ calls: batch }: { calls: Array<{ id: string; name: string }> }) => {
          const c = batch[0]!
          calls.push(c.name)
          const result = c.name === 'toolbox'
            ? (() => {
                allowWait = false
                return { isError: true, content: [{ type: 'text', text: 'Tool "wait_agent" is deferred and not yet loaded' }] }
              })()
            : { content: [{ type: 'text', text: 'activated' }] }
          return { results: [{ callId: c.id, result }] }
        },
      },
      dshName: 'toolbox',
      args: { action: 'call', tool: 'wait_agent', arguments: { timeout_ms: 1_000 } },
      callId: 'deferred-1',
      initialStep: undefined,
      agent: {},
      isPtc: false,
      allows: (name: string) => name === 'wait_agent' ? allowWait : true,
      res: {},
      clientSignal: new AbortController().signal,
      toolChanges: new ToolChangeHub(),
      audit: (line: string) => { audits.push(line) },
    } as never)
    assert.deepEqual(outcome, { status: 403, body: { error: 'tool unavailable for this session step' } })
    assert.deepEqual(calls, ['toolbox', 'defer_execute_tool'])
    assert.ok(audits.includes('deferred: activating via defer_execute_tool'))
    assert.equal(audits.some(line => line.startsWith('deferred-retried')), false)
  })
})
