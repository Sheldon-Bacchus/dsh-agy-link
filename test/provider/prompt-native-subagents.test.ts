// Prompt-level ban on AGY's own black-box subagents (issue #258).
//
// `bridgeRouting` only qualifies tools whose NAME collides with a bridged DSH
// tool. `invoke_subagent` / `define_subagent` / `manage_subagents` /
// `browser_subagent` / `swarm` / `run_workflow` collide with nothing, so
// `showOrchestration: false` alone still let a model spawn an agy-internal
// subagent and bypass SWS routing, quota accounting and the shared task board.
// `nativeSubagents: false` must put an unconditional, name-level ban at the head
// of every non-aux prompt — and it must only recommend a delegation tool that the
// bridge REALLY exposes, never a bare name the model cannot call.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { AgyGenerateOptions } from '../../src/common/protocol.ts'
import {
  AGY_NATIVE_ORCHESTRATION_TOOLS,
  AGY_NATIVE_SUBAGENT_TOOLS,
} from '../../src/common/subagent-guard.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import { SessionStore } from '../../src/host/sessions.ts'
import { buildPromptPlan, nativeSubagentGuard, type PromptPlanDeps } from '../../src/provider/prompt.ts'
import { purposePolicy } from '../../src/provider/purpose-policy.ts'
import type { CallContext } from '../../src/provider/call-context.ts'

const SERVER = 'dsh-tools-4242'

function msg(role: 'user' | 'assistant', text: string): Message {
  return { role, content: [{ type: 'text', text }] } as unknown as Message
}

function tool(name: string): { name: string; description: string; parameters: Record<string, unknown> } {
  return { name, description: '', parameters: {} }
}

function makeCallCtx(sessionKey: string, workspaceRoot: string, cfg: PluginConfig, patch: Partial<CallContext> = {}): CallContext {
  return {
    cfg,
    bin: 'agy',
    purpose: 'chat',
    sessionKey,
    workspaceRoot,
    neutralAuxWorkspace: false,
    permissionMode: 'auto',
    isCodeMode: true,
    hasToolSupport: true,
    isAux: false,
    isCompaction: false,
    isTitle: false,
    isReview: false,
    isTranslate: false,
    isImage: false,
    isTranslateSession: false,
    translateSession: null,
    ...patch,
  }
}

async function withTempDshHome<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-subagents-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Plan the prompt for one short user turn under the given config/context. */
async function plan(
  dir: string,
  cfg: PluginConfig,
  ctx: CallContext,
  options: Partial<AgyGenerateOptions> = {},
  bridgeServer?: string,
): Promise<string> {
  const deps: PromptPlanDeps = {
    store: new SessionStore(join(dir, 'sessions.json')),
    getActiveRun: () => undefined,
    recentlyCompactedSessions: new Map(),
    deliverContext: async () => '',
  }
  const built = await buildPromptPlan({
    ...(bridgeServer === undefined ? {} : { bridgeServer }),
    options: { messages: [msg('user', 'wire the new endpoint')], model: 'test', provider: 'antigravity', ...options },
    cfg,
    ctx,
    policy: purposePolicy(ctx),
    account: undefined,
    model: 'test',
    activeModel: 'test',
    deps,
  })
  return built.prompt
}

test('nativeSubagentGuard is inert while nativeSubagents stays at its default', () => {
  const cfg = defaultConfig()
  assert.equal(cfg.nativeSubagents, true, 'opt-out: AGY native subagents stay available on upgrade')
  assert.equal(nativeSubagentGuard(cfg), '')
  assert.equal(nativeSubagentGuard({ ...cfg, mcpBridge: true }, [tool('subagent')], SERVER), '')
})

test('nativeSubagentGuard names every AGY-native subagent and orchestration tool', () => {
  const cfg = { ...defaultConfig(), nativeSubagents: false }
  const guard = nativeSubagentGuard(cfg)
  for (const name of AGY_NATIVE_SUBAGENT_TOOLS) {
    assert.ok(guard.includes(name), `the ban must name ${name}: ${guard}`)
  }
  for (const name of AGY_NATIVE_ORCHESTRATION_TOOLS) {
    assert.ok(guard.includes(name), `the ban must name the native ${name} entry point: ${guard}`)
  }
  assert.match(guard, /nativeSubagents=false/)
  assert.match(guard, /DISABLED/)
})

test('a real bridge names only the delegation tools it actually exposes', () => {
  const cfg = { ...defaultConfig(), nativeSubagents: false, mcpBridge: true }
  const guard = nativeSubagentGuard(cfg, [tool('subagent'), tool('sws_team_dispatch'), tool('read_file')], SERVER)
  assert.match(guard, new RegExp('MCP server ' + SERVER))
  assert.ok(guard.includes('subagent'), 'the bridged delegation tool must be named')
  assert.ok(guard.includes('sws_team_dispatch'))
  assert.ok(!guard.includes('read_file'), 'unrelated bridged tools are not delegation routes')
  assert.ok(!guard.includes('sws_subagent'), 'a tool the bridge does not expose must never be recommended')
  assert.doesNotMatch(guard, /do the work yourself/)
  // A normalized MCP name is spelled out, exactly like the bridge routing hint does.
  const renamed = nativeSubagentGuard(cfg, [tool('subagent'), tool('subagent')], SERVER)
  assert.match(renamed, /subagent \(MCP name subagent__2\)/)
})

test('without a live bridge no bare delegation tool is recommended', () => {
  const cfg = { ...defaultConfig(), nativeSubagents: false }
  const bridged = { ...cfg, mcpBridge: true }
  const tools = [tool('subagent'), tool('sws_subagent'), tool('sws_team_dispatch'), tool('subagent_fork')]
  // mcpBridge off, no server announced, or an allowlist that keeps none of them.
  for (const [label, guard] of [
    ['mcpBridge off', nativeSubagentGuard(cfg, tools, SERVER)],
    ['no bridge server', nativeSubagentGuard(bridged, tools)],
    ['allowlist excludes delegation', nativeSubagentGuard({ ...bridged, mcpToolAllowlist: 'read_file' }, tools, SERVER)],
  ] as const) {
    assert.match(guard, /no bridged DSH\/SWS delegation tool/, label)
    assert.match(guard, /do the work yourself/, label)
    for (const name of ['sws_subagent', 'sws_team_dispatch', 'subagent_fork']) {
      assert.ok(!guard.includes(name), `${label}: ${name} is not callable here`)
    }
  }
})

test('buildPromptPlan leads the prompt with the ban and keeps the request', async () => {
  await withTempDshHome(async (dir) => {
    const cfg = { ...defaultConfig(), nativeSubagents: false }
    const prompt = await plan(dir, cfg, makeCallCtx('sess-native-off', dir, cfg))
    assert.ok(prompt.startsWith('AGY-native subagent orchestration is DISABLED'), prompt.slice(0, 200))
    assert.ok(prompt.includes('wire the new endpoint'), 'the live request must survive the ban')
    // The ban is ONE head block, not a sentence sprinkled through the request.
    const head = prompt.slice(0, prompt.indexOf('\n\n'))
    assert.ok(head.includes('invoke_subagent') && head.includes('browser_subagent'), head)
  })
})

test('a forwarded system prompt never drops the ban', async () => {
  await withTempDshHome(async (dir) => {
    const cfg = { ...defaultConfig(), nativeSubagents: false, forwardSystemPrompt: true }
    const prompt = await plan(
      dir,
      cfg,
      makeCallCtx('sess-native-sys', dir, cfg, { isReview: false }),
      { system: 'You are a meticulous TypeScript expert.' },
    )
    assert.ok(prompt.includes('nativeSubagents=false'), 'the ban must ride the head-of-prompt routing slot')
    assert.ok(prompt.includes('wire the new endpoint'))
    assert.ok(prompt.indexOf('nativeSubagents=false') < prompt.indexOf('wire the new endpoint'))
  })
})

test('the ban and the MCP bridge hint share the prompt head', async () => {
  await withTempDshHome(async (dir) => {
    const cfg = { ...defaultConfig(), nativeSubagents: false, mcpBridge: true }
    const prompt = await plan(
      dir,
      cfg,
      makeCallCtx('sess-native-bridge', dir, cfg),
      { tools: [tool('subagent'), tool('read_file')] },
      SERVER,
    )
    assert.ok(prompt.startsWith('AGY-native subagent orchestration is DISABLED'), prompt.slice(0, 160))
    assert.match(prompt, new RegExp('MCP server ' + SERVER))
    assert.ok(prompt.includes('wire the new endpoint'))
  })
})

test('a leading native slash command is rejected before any agy call', async () => {
  await withTempDshHome(async (dir) => {
    const off = { ...defaultConfig(), nativeSubagents: false }
    const ctx = makeCallCtx('sess-native-slash', dir, off)
    for (const text of ['/swarm split the tests', '/review_subagent the diff', '/invoke_subagent audit']) {
      await assert.rejects(
        plan(dir, off, ctx, { messages: [msg('user', text)] }),
        /nativeSubagents=false/,
        text + ' must never reach agy',
      )
    }
    // Safe commands still lead the prompt; ordinary paths are not commands.
    const planned = await plan(dir, off, ctx, { messages: [msg('user', '/plan design auth')] })
    assert.ok(planned.startsWith('/plan design auth'), planned.slice(0, 120))
    for (const text of ['/etc/hosts check', '/swarm/readme.md']) {
      const plain = await plan(dir, off, ctx, { messages: [msg('user', text)] })
      assert.ok(plain.includes(text), text + ' must stay plain text: ' + plain.slice(0, 160))
    }
    // nativeSubagents: true keeps forwarding the native command.
    const on = defaultConfig()
    const forwarded = await plan(dir, on, makeCallCtx('sess-native-slash-on', dir, on), {
      messages: [msg('user', '/swarm split the tests')],
    })
    assert.ok(forwarded.startsWith('/swarm split the tests'), forwarded.slice(0, 120))
  })
})

test('nativeSubagents: true leaves the prompt untouched', async () => {
  await withTempDshHome(async (dir) => {
    const cfg = defaultConfig()
    const prompt = await plan(dir, cfg, makeCallCtx('sess-native-on', dir, cfg))
    assert.equal(prompt, 'wire the new endpoint')
    assert.ok(!prompt.includes('nativeSubagents'))
  })
})

test('aux, image and translation calls never receive the ban', async () => {
  await withTempDshHome(async (dir) => {
    const cfg = { ...defaultConfig(), nativeSubagents: false }
    const aux = await plan(dir, cfg, makeCallCtx('sess-native-aux', dir, cfg, { isAux: true, purpose: 'session-title', isTitle: true }))
    assert.ok(!aux.includes('nativeSubagents'), 'auxiliary calls carry no tools and must not pay the ban')

    const image = await plan(
      dir,
      cfg,
      makeCallCtx('sess-native-image', dir, cfg, { isAux: true, purpose: 'image', isImage: true }),
      { agyImagePrompt: 'draw a lighthouse' },
    )
    assert.equal(image, 'draw a lighthouse', 'the image prompt is verbatim')

    const translate = await plan(
      dir,
      cfg,
      makeCallCtx('sess-native-tsl', dir, cfg, {
        isAux: true,
        purpose: 'translation',
        isTranslate: true,
        isTranslateSession: true,
        translateSession: { setup: 'you translate', text: '' },
      }),
    )
    assert.ok(translate.startsWith('you translate'), translate.slice(0, 120))
    assert.ok(!translate.includes('nativeSubagents'))
  })
})
