import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { prepareMcpTools, type McpToolDef } from '../../src/host/mcp-schema.ts'
import { isCoreMcpTool, isEssentialMcpTool } from '../../src/host/mcp-toolbox.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

describe('mcp-toolbox overflow guard', () => {
  it('prunes largest non-core tools while keeping core tools when stage 2 still overflows', () => {
    const coreTool: McpToolDef = {
      name: 'sws_subagent',
      dshName: 'sws_subagent',
      description: 'Core subagent dispatcher',
      inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } },
    }
    const bigNonCore: McpToolDef[] = Array.from({ length: 10 }, (_, i) => ({
      name: `custom_heavy_${i}`,
      dshName: `custom_heavy_${i}`,
      description: 'Non-core tool ' + 'x'.repeat(200),
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 12 }, (__, j) => [`param_${j}_with_long_key_name`, { type: 'string' }]),
        ),
      },
    }))
    const logs: string[] = []
    const fitted = prepareMcpTools([coreTool, ...bigNonCore], 900, 0, (m) => logs.push(m))
    assert.ok(fitted.some((t) => t.dshName === 'sws_subagent'), 'core tool survives')
    assert.ok(fitted.length < bigNonCore.length + 1, 'non-core tools were pruned')
    assert.ok(logs.some((l) => l.includes('budget guard')))
  })

  it('recognizes core/essential tool prefixes and throws AGY_MCP_BUDGET_EXCEEDED on impossible limits', async () => {
    const tools: McpToolDef[] = [
      { name: 'terminal_read', dshName: 'terminal_read', description: 'Read terminal', inputSchema: { type: 'object', properties: {} } },
      { name: 'schedule_list', dshName: 'schedule_list', description: 'List schedules', inputSchema: { type: 'object', properties: {} } },
    ]
    assert.equal(isCoreMcpTool(tools[0]!), true)
    assert.equal(isEssentialMcpTool(tools[1]!), true)
    assert.throws(() => prepareMcpTools(tools, 10), (err: Error & { code?: string }) => err.code === 'AGY_MCP_BUDGET_EXCEEDED')

    const bridge = await startMcpBridge({
      bridgeScript: '/unused/bridge.mjs',
      allowlist: () => '',
      tools: () => ({
        schemas: () => Array.from({ length: 300 }, (_, i) => ({
          name: `sws_tool_${i}`,
          description: `Core tool ${i}`,
          parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
        })),
        execute: async () => ({ results: [] }),
      }),
    })
    try {
      const res = await fetch(bridge.url + '/tools', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + bridge.token },
      })
      assert.equal(res.status, 503)
      const body = (await res.json()) as { error: string }
      assert.equal(body.error, 'AGY_MCP_BUDGET_EXCEEDED')
    } finally {
      await bridge.close()
    }
  })
})
