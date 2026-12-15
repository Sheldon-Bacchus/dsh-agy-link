import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { runSerializedPtc, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'
import { prepareMcpTools, type McpToolDef } from '../../src/host/mcp-schema.ts'
import { sortMcpToolsByPriority, toolPriorityTier } from '../../src/host/mcp-toolbox.ts'
import { mountHostTools } from '../../src/host/plugin-wiring.ts'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'
import { defaultConfig } from '../../src/common/types.ts'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object', properties: {} } })

test('PTC port: resolveStepSchemas unfolds selectBaseRoot(agent).bindings(agent, toolStep) and strips run_code', () => {
  const agent = { session: { id: 'ptc-bindings' } }
  const toolStep = { declarations: [schema('run_code')] }
  const step = {
    agent,
    toolStep,
    toolSet: { view: () => new Map([['run_code', {}]]) },
    schemas: [schema('run_code')],
  }
  const svc = {
    getAll: () => [schema('run_code')],
    selectBaseRoot: (scope: unknown) => {
      assert.equal(scope, agent)
      return {
        bindings: (s: unknown, ts: unknown) => {
          assert.equal(s, agent)
          assert.equal(ts, toolStep)
          return [schema('run_code'), schema('read'), schema('pwsh'), schema('sws_team_dispatch')]
        },
      }
    },
  }
  assert.deepEqual(resolveStepSchemas(step, svc).map((t) => t.name), ['read', 'pwsh', 'sws_team_dispatch'])
})

test('PTC port: sortMcpToolsByPriority places eager, pins, core/team/timeline, local, then external mcp__* tools', () => {
  const mk = (dshName: string, eager = false): McpToolDef => ({
    name: dshName,
    dshName,
    description: dshName,
    inputSchema: { type: 'object', properties: {} },
    ...(eager ? { _meta: { 'antigravity/alwaysLoad': true } } : {}),
  })
  const raw = [
    mk('mcp__rcsb__get_entries'),
    mk('wiki-local__wiki_read_page'),
    mk('custom_local_helper'),
    mk('timeline_tasks'),
    mk('sws_subagent'),
    mk('apply_patch'),
    mk('user_pinned_tool'),
    mk('read', true),
  ]
  const sorted = sortMcpToolsByPriority(raw, new Set(['user_pinned_tool']))
  assert.deepEqual(sorted.map((t) => t.dshName), [
    'read',
    'user_pinned_tool',
    'timeline_tasks',
    'sws_subagent',
    'apply_patch',
    'custom_local_helper',
    'mcp__rcsb__get_entries',
    'wiki-local__wiki_read_page',
  ])
  assert.equal(toolPriorityTier(sorted[0]!, new Set(['user_pinned_tool'])), 4)
  assert.equal(toolPriorityTier(sorted[1]!, new Set(['user_pinned_tool'])), 3)
  assert.equal(toolPriorityTier(sorted[2]!, new Set()), 2)
  assert.equal(toolPriorityTier(sorted[5]!, new Set()), 1)
  assert.equal(toolPriorityTier(sorted[6]!, new Set()), 0)

  const prepared = prepareMcpTools(raw, undefined, 0, undefined, true, ['user_pinned_tool'])
  assert.equal(prepared[0]?.dshName, 'user_pinned_tool')
  assert.equal(prepared[1]?.dshName, 'read')
  assert.deepEqual(prepared.slice(2).map((t) => t.dshName), [
    'timeline_tasks',
    'sws_subagent',
    'apply_patch',
    'custom_local_helper',
    'mcp__rcsb__get_entries',
    'wiki-local__wiki_read_page',
  ])
})

test('PTC port: setMirrorToolCheck falls back to run_code + selectBaseRoot(agent).bindings(agent) for agy_tool', async () => {
  type FakeCtx = Context & { provide: (k: string, v: unknown) => void; fiber: { dispose: () => Promise<void> } }
  const ctx = new Context() as FakeCtx
  const agent = { id: 'sess-ptc', session: { id: 'sess-ptc' } }
  let activeBindings = [{ name: 'agy_tool' }, { name: 'read' }]
  const toolsSvc = {
    register: () => () => {},
    get: (name: string, scope?: unknown) => (scope === agent && name === 'run_code' ? {} : undefined),
    selectBaseRoot: (scope?: unknown) => (scope === agent ? { bindings: () => activeBindings } : undefined),
  }
  const agentsSvc = { get: (id: unknown) => (id === 'sess-ptc' ? agent : undefined) }
  ctx.plugin({
    name: 'fake-services',
    apply(c: Context) {
      const fc = c as FakeCtx
      fc.provide('tools', toolsSvc)
      fc.provide('agents', agentsSvc)
    },
  })
  const checkHolder: { fn: ((sessionId?: string) => boolean) | null } = { fn: null }
  const services = {
    getConfig: () => ({ ...defaultConfig(), enabled: true, askTool: false, imageTool: false }),
    bin: () => '/usr/bin/agy',
    version: () => null,
    resolveVersion: async () => null,
    pool: {},
    geminiKeys: {},
    catalog: { get: () => [] },
    imageService: {},
    runs: {},
    log: () => {},
    readEffortUnsupported: () => new Set(),
    rememberEffortUnsupported: () => {},
    setMirrorToolCheck: (fn: (sessionId?: string) => boolean) => { checkHolder.fn = fn },
    semaphore: { acquire: async () => () => {} },
    recordMirrorCall: () => {},
    noteBridgeReady: () => {},
  }
  mountHostTools(ctx, services as never, () => false)
  await new Promise((r) => setTimeout(r, 20))
  try {
    assert.ok(checkHolder.fn, 'setMirrorToolCheck must register callback')
    assert.equal(checkHolder.fn('sess-ptc'), true)
    activeBindings = [{ name: 'read' }]
    assert.equal(checkHolder.fn('sess-ptc'), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('PTC port: EventMapper skips RUNNING cuts in Code Mode while still cutting on DONE and in Native Mode', () => {
  const runningEv = { kind: 'step', stepKey: 's-run', stepKind: 'tool', state: 'RUNNING', text: 'running', tool: { name: 'pwsh', args: {} } }
  const doneEv = { kind: 'step', stepKey: 's-run', stepKind: 'tool', state: 'DONE', text: '', tool: { name: 'pwsh', args: {}, output: 'ok' } }

  const ptcMapper = new EventMapper({ runId: 'r-ptc', cutOnTool: true, useCodeWrapper: true })
  assert.deepEqual([...ptcMapper.map(runningEv as never, 0)], [])
  assert.equal(ptcMapper.isFinished, false)
  const doneChunks = [...ptcMapper.map(doneEv as never, 1)]
  assert.equal(ptcMapper.isFinished, true)
  assert.ok(doneChunks.some((c) => c.type === 'block-end' && (c as { block?: { type?: string } }).block?.type === 'tool-call'))

  const nativeMapper = new EventMapper({ runId: 'r-nat', cutOnTool: true, useCodeWrapper: false })
  ;[...nativeMapper.map(runningEv as never, 0)]
  assert.equal(nativeMapper.isFinished, true)
})

test('PTC port: BridgeSteps lease.drain(timeoutMs) waits for in-flight serialized PTC dispatches', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 's-drain' } }
  const ac = new AbortController()
  steps.capture({ agent, signal: ac.signal, toolSet: { view: () => new Map([['run_code', {}]]) } })
  const lease = steps.enter(agent, { sessionId: 's-drain', signal: ac.signal, tools: [schema('run_code')] })!
  let release!: () => void
  const inflight = runSerializedPtc(agent, ac.signal, () => new Promise<string>((resolve) => {
    release = () => resolve('done')
  }))
  let drained = false
  const drainPromise = lease.drain!(30_000).then(() => { drained = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(drained, false)
  release()
  assert.equal(await inflight, 'done')
  await drainPromise
  assert.equal(drained, true)
  lease.close()
})
