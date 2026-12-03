// Regression tests for PTC-collapsed steps on the reverse MCP bridge:
// 1. `/tools` unfolds real step-admitted schemas via `svc.schemas(step.agent, step.toolSet)`
//    when `step.schemas` is collapsed to `[run_code]`, and applies `host-only` + `allowlist`.
// 2. `/call` dispatches allowed tools through `run_code` while keeping the allowlist-filtered
//    `step.toolSet` and surfaces both text and image attachments from `additionalContexts`.
// 3. Disallowed tools are still rejected with HTTP 403 before reaching `run_code`.
// 4. Deferred tools auto-activate via `run_code` (`defer_execute_tool`) and retry once.
// 5. Python PTC runtimes receive valid `json.loads(...)` wrapper code.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { buildPtcCallProgram } from '../../src/host/mcp-ptc.ts'

test('PTC-collapsed step unfolds tools on /tools and executes allowed tools via run_code', async () => {
  const steps = new BridgeSteps()
  const executed: Array<{ name: string; args: unknown; visibleNames: string[] }> = []

  const realSchemas = [
    { name: 'read', description: 'basic read', parameters: { type: 'object' } },
    { name: 'sws_subagent', description: 'delegate subagent', parameters: { type: 'object', properties: { task: { type: 'string' } } } },
    { name: 'sws_team_dispatch', description: 'dispatch team', parameters: { type: 'object' } },
    { name: 'workflow_lite', description: 'lightweight workflow', parameters: { type: 'object' } },
    { name: 'defer_execute_tool', description: 'activate deferred tool', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'secret_tool', description: 'not in allowlist', parameters: { type: 'object' } },
  ]
  const toolMap = new Map(realSchemas.map((s) => [s.name, s]))
  const allowlist = 'sws_subagent,sws_team_dispatch,workflow_lite,defer_execute_tool,read'

  const bridge = await startMcpBridge({
    bridgeScript: '/unused/bridge.mjs',
    scope: () => 'host-only',
    allowlist: () => allowlist,
    resolveStep: (k) => steps.resolve(k),
    tools: () => ({
      schemas: (_scope, toolSet) => {
        if (!toolSet) return []
        const visible = toolSet.view(_scope)
        return realSchemas.filter((s) => visible.has(s.name))
      },
      execute: async ({ calls, arguments: args, toolSet, agent }) => {
        const call = calls[0]!
        const visibleNames = toolSet ? [...toolSet.view(agent).keys()].sort() : []
        executed.push({ name: call.name, args, visibleNames })
        if (call.name !== 'run_code') {
          return {
            results: [{
              callId: call.id,
              result: { isError: true, content: [{ type: 'text', text: `only run_code is callable directly` }] },
            }],
          }
        }
        return {
          results: [{
            callId: call.id,
            result: {
              content: [{ type: 'text', text: 'ptc-ok:' + String((args as { description?: string })?.description) }],
              additionalContexts: [{
                role: 'user',
                content: [
                  { type: 'text', text: 'frame' },
                  { type: 'image', data: 'QUJD', mimeType: 'image/png' },
                ],
              }],
            },
          }],
        }
      },
    }),
  })

  const agent = { session: { id: 'sess-ptc-1' } }
  const signal = new AbortController().signal
  steps.capture({ agent, signal, toolSet: { view: () => toolMap } })
  const lease = steps.enter(agent, {
    signal,
    sessionId: 'sess-ptc-1',
    tools: [{ name: 'run_code', description: 'Execute a TypeScript program against the available tools.', parameters: { type: 'object' } }],
  })!
  const routeToken = lease.bind('acc-ptc-1')

  try {
    const listRes = await fetch(bridge.url + '/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: '{}',
    })
    assert.equal(listRes.status, 200)
    const listBody = (await listRes.json()) as { tools: Array<{ name: string; dshName: string }> }
    assert.deepEqual(
      listBody.tools.map((t) => t.dshName).sort(),
      ['defer_execute_tool', 'sws_subagent', 'sws_team_dispatch', 'workflow_lite'],
    )

    const callRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'sws_subagent', arguments: { task: 'audit' } }),
    })
    assert.equal(callRes.status, 200)
    const callBody = (await callRes.json()) as { ok: boolean; text?: string; content?: Array<{ type: string; data?: string }> }
    assert.equal(callBody.ok, true)
    assert.equal(callBody.text, 'ptc-ok:mcp-bridge: sws_subagent')
    assert.ok(callBody.content?.some((b) => b.type === 'image' && b.data === 'QUJD'))
    assert.equal(executed.length, 1)
    assert.equal(executed[0]!.name, 'run_code')
    assert.match(String((executed[0]!.args as { code?: string }).code), /return await tools\["sws_subagent"\]\(\{"task":"audit"\}\);/)
    assert.deepEqual(executed[0]!.visibleNames, ['defer_execute_tool', 'sws_subagent', 'sws_team_dispatch', 'workflow_lite'])

    const denyRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'secret_tool', arguments: {} }),
    })
    assert.equal(denyRes.status, 403)
    assert.equal(executed.length, 1)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('PTC-collapsed step auto-activates deferred tool via run_code and retries once', async () => {
  const steps = new BridgeSteps()
  const codes: string[] = []
  let activated = false

  const realSchemas = [
    { name: 'workflow_lite', description: 'wf', parameters: { type: 'object' } },
    { name: 'defer_execute_tool', description: 'load', parameters: { type: 'object', properties: { tool_name: { type: 'string' } } } },
  ]
  const toolMap = new Map(realSchemas.map((s) => [s.name, s]))

  const bridge = await startMcpBridge({
    bridgeScript: '/unused/bridge.mjs',
    allowlist: () => 'workflow_lite,defer_execute_tool',
    resolveStep: (k) => steps.resolve(k),
    tools: () => ({
      schemas: () => realSchemas,
      execute: async ({ calls, arguments: args }) => {
        const call = calls[0]!
        assert.equal(call.name, 'run_code')
        const code = String((args as { code?: string }).code ?? '')
        codes.push(code)
        if (code.includes('defer_execute_tool')) {
          activated = true
          return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'loaded' }] } }] }
        }
        if (!activated) {
          return {
            results: [{
              callId: call.id,
              result: { isError: true, content: [{ type: 'text', text: 'code run failed (error): Tool "workflow_lite" is deferred and not yet loaded' }] },
            }],
          }
        }
        return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'wf-ran' }] } }] }
      },
    }),
  })

  const agent = { session: { id: 'sess-ptc-defer' } }
  const signal = new AbortController().signal
  steps.capture({ agent, signal, toolSet: { view: () => toolMap } })
  const lease = steps.enter(agent, {
    signal,
    sessionId: 'sess-ptc-defer',
    tools: [{ name: 'run_code', description: 'Execute a TypeScript program.', parameters: { type: 'object' } }],
  })!
  const routeToken = lease.bind('acc-ptc-defer')

  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token, 'X-DSH-Route': routeToken },
      body: JSON.stringify({ dshName: 'workflow_lite', arguments: { action: 'status' } }),
    })
    const body = (await res.json()) as { ok: boolean; text?: string }
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.match(body.text ?? '', /activated via defer_execute_tool and retried once/)
    assert.match(body.text ?? '', /wf-ran/)
    assert.equal(codes.length, 3)
    assert.match(codes[1]!, /defer_execute_tool/)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('buildPtcCallProgram emits valid Python json.loads wrapper for Python PTC runtimes', () => {
  const prog = buildPtcCallProgram('sws_route_plan', { force: true, extra: null }, 'Execute a Python program against the available tools.')
  assert.match(prog.code, /^import json\nreturn await getattr\(tools, "sws_route_plan"\)\(json\.loads\(/)
  assert.equal(prog.description, 'mcp-bridge: sws_route_plan')
})
