import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { formatMcpServerLabel, isDshBridgeServer } from '../../src/common/bridge-tools.ts'
import { mirrorCardModel } from '../../src/client/toolview/card-model.ts'
import { CardBody } from '../../src/client/toolview/card-bodies.ts'
import { displayTitle } from '../../src/client/toolview/format.ts'
import { AgyMirrorToolView } from '../../src/client/toolview/mirror-view.ts'
import { AgyRunCodeToolView } from '../../src/client/toolview/run-code-view.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { runSerializedPtc, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'
import { prepareMcpTools, type McpToolDef } from '../../src/host/mcp-schema.ts'
import { sortMcpToolsByPriority, toolPriorityTier } from '../../src/host/mcp-toolbox.ts'
import { mountHostTools } from '../../src/host/plugin-wiring.ts'
import { toolStepBrief } from '../../src/provider/mirror/brief.ts'
import { presentMirrorCall } from '../../src/provider/mirror/present.ts'
import { buildMirrorRunCode } from '../../src/provider/mirror/runcode.ts'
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

test('PTC port: session-hashed dsh-tools server ids are formatted cleanly in cards, badges, and step briefs', () => {
  const srv = 'dsh-tools-56874-717c29bfb55d'
  assert.equal(isDshBridgeServer(srv), true)
  assert.equal(isDshBridgeServer('dsh-tools-14730'), true)
  assert.equal(isDshBridgeServer('task-tracker'), false)
  assert.equal(formatMcpServerLabel(srv), 'DSH')
  assert.equal(formatMcpServerLabel('task-tracker'), 'task-tracker')

  const pending = presentMirrorCall({
    tool: 'call_mcp_tool',
    input: { ServerName: srv, ToolName: 'sws_team_dispatch', Arguments: { task: 'x' } },
  })
  assert.equal(pending?.card, 'generic')
  if (pending?.card === 'generic') assert.equal(pending.title, 'DSH: sws_team_dispatch')
  assert.equal(toolStepBrief('call_mcp_tool', { ServerName: srv, ToolName: 'sws_team_dispatch', Arguments: {} }), 'DSH: sws_team_dispatch')
  assert.equal(toolStepBrief('call_mcp_tool', { ServerName: 'my-service', ToolName: 'custom_query', Arguments: {} }), 'my-service: custom_query')

  const card = mirrorCardModel({
    type: 'tool-result',
    callId: 'c-bridge',
    toolName: 'agy_tool',
    status: 'done',
    call: {
      name: 'agy_tool',
      argsRaw: JSON.stringify({
        run: 'r1',
        step: 1,
        tool: 'call_mcp_tool',
        input: { ServerName: srv, ToolName: 'sws_team_dispatch', Arguments: {} },
      }),
    },
    content: ['ok'],
  } as never)
  assert.deepEqual(card.badges, [{ label: 'DSH', tone: 'accent' }])
  assert.equal(card.title, 'sws_team_dispatch')
  assert.equal(displayTitle(card), 'sws_team_dispatch')
  const html = renderToStaticMarkup((React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement(CardBody, { model: card }))
  assert.match(html, /<span class="agy-tv-card-path">DSH: sws_team_dispatch<\/span>/)
})

test('PTC port: run_code mirror wrapper avoids duplicate tool names and hides redundant agy_tool cursor sub-call', () => {
  const brief = toolStepBrief('call_mcp_tool', { ServerName: 'dsh-tools-50705-2c978e7b8ff8', ToolName: 'job_list', Arguments: {} })
  assert.equal(brief, 'DSH: job_list')
  const built = buildMirrorRunCode('r-ptc', 12, 'job_list', brief)
  assert.equal(built.description, 'DSH: job_list')

  const subCall = {
    kind: 'tool-result',
    call: { name: 'agy_tool', argsRaw: JSON.stringify({ run: 'r-ptc', step: 12 }) },
    content: [{ type: 'text', text: '(no background jobs)' }],
    isError: false,
  }
  const createEl = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement
  const subHtml = renderToStaticMarkup(createEl(AgyMirrorToolView, { callId: 'sub-1', toolName: 'agy_tool', block: subCall }))
  assert.equal(subHtml, '', 'inner bare {run,step} agy_tool sub-call should be suppressed')

  const outerBlock = {
    kind: 'tool-result',
    call: { name: 'run_code', argsRaw: JSON.stringify(built) },
    content: [],
    isError: false,
    subCalls: [subCall],
  }
  const outerHtml = renderToStaticMarkup(createEl(AgyRunCodeToolView, { callId: 'outer-1', toolName: 'run_code', block: outerBlock }))
  assert.match(outerHtml, /<span class="agy-tv-title">job_list<\/span>/)
  assert.doesNotMatch(outerHtml, /agy-tv-summary/, 'must not duplicate job_list in summary when summary equals title')
  assert.match(outerHtml, /DSH/)
  assert.match(outerHtml, /\(no background jobs\)/, 'forwards settled subCall output to outer card preview')

  const pwshBrief = toolStepBrief('call_mcp_tool', {
    ServerName: 'dsh-tools-50705-2c978e7b8ff8',
    ToolName: 'pwsh',
    Arguments: { command: 'git status' },
  })
  assert.equal(pwshBrief, '$ git status')
  const pwshBuilt = buildMirrorRunCode('r-ptc', 13, 'pwsh', pwshBrief)
  const pwshHtml = renderToStaticMarkup(createEl(AgyRunCodeToolView, {
    callId: 'outer-pwsh',
    toolName: 'run_code',
    block: { kind: 'tool-result', call: { name: 'run_code', argsRaw: JSON.stringify(pwshBuilt) }, content: [], isError: false },
  }))
  assert.match(pwshHtml, /git status/)
  assert.doesNotMatch(pwshHtml, /"description"/)

  const readBrief = toolStepBrief('call_mcp_tool', {
    ServerName: 'dsh-tools-50705-2c978e7b8ff8',
    ToolName: 'read',
    Arguments: { file_path: 'C:/repo/package.json' },
  })
  assert.equal(readBrief, 'read C:/repo/package.json')
  const readBuilt = buildMirrorRunCode('r-ptc', 14, 'read', readBrief)
  const readHtml = renderToStaticMarkup(createEl(AgyRunCodeToolView, {
    callId: 'outer-read',
    toolName: 'run_code',
    block: { kind: 'tool-result', call: { name: 'run_code', argsRaw: JSON.stringify(readBuilt) }, content: [], isError: false },
  }))
  assert.match(readHtml, /C:\/repo\/package\.json/)
})
