// AGY-native subagent boundary on the ONE-SHOT paths (issue #258).
//
// `agy_ask` runs agy through `runAgyOnce`, which has no ACP permission callback:
// a leading `/swarm` would spawn an agy-internal agent unopposed. The one-shot
// therefore refuses a leading native-orchestration command and, when asked,
// prefixes the (bridge-less) native-subagent ban. A node script stands in for the
// agy binary so the argv that WOULD be sent is observable without spawning agy.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import { defineAgyAskTool } from '../../src/host/ask-tool.ts'
import { runAgyOnce } from '../../src/host/oneshot.ts'

const BAN_HEAD = 'AGY-native subagent orchestration is DISABLED'

/** A stand-in agy: records its argv and answers with a normal result envelope. */
function makeFakeAgy(dir: string): { bin: string; log: string } {
  const log = join(dir, 'argv.jsonl')
  const bin = join(dir, 'fake-agy.mjs')
  writeFileSync(bin, [
    "import { appendFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    'appendFileSync(' + JSON.stringify(log) + ", JSON.stringify(args) + String.fromCharCode(10))",
    "console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'OK', response: 'ok', usage: { total_tokens: 5 } } }))",
    '',
  ].join('\n'), 'utf8')
  return { bin, log }
}

function oneshotDeps(cfg: PluginConfig, bin: string) {
  return { cfg: () => cfg, bin: () => bin, acquireSlot: async () => ({ release: () => {} }) }
}

/** The prompt the last run would have sent on argv (`-p <prompt>`). */
function promptOf(log: string): string {
  if (!existsSync(log)) return ''
  const lines = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
  const argv = JSON.parse(lines[lines.length - 1] ?? '[]') as string[]
  const at = argv.indexOf('-p')
  return at >= 0 ? (argv[at + 1] ?? '') : ''
}

test('runAgyOnce refuses a leading native-orchestration command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-native-'))
  try {
    const { bin, log } = makeFakeAgy(dir)
    const off = { ...defaultConfig(), suppressAgyAutoUpdate: false, nativeSubagents: false }
    for (const prompt of ['/swarm split the tests', '/review_subagent the diff', '/invoke_subagent audit']) {
      const res = await runAgyOnce(oneshotDeps(off, bin), { prompt, cwd: dir })
      assert.equal(res.ok, false, prompt)
      assert.equal(res.durationMs, 0)
      assert.match(String(res.error), /nativeSubagents=false/, prompt)
      assert.match(String(res.error), /sws_team_dispatch/, prompt)
    }
    assert.equal(existsSync(log), false, 'a refused command must never spawn agy')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runAgyOnce still forwards /plan, ordinary paths and nativeSubagents: true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-native-ok-'))
  try {
    const { bin, log } = makeFakeAgy(dir)
    const off = { ...defaultConfig(), suppressAgyAutoUpdate: false, nativeSubagents: false }
    const on = { ...off, nativeSubagents: true }

    assert.equal((await runAgyOnce(oneshotDeps(off, bin), { prompt: '/plan design auth', cwd: dir })).ok, true)
    assert.equal(promptOf(log), '/plan design auth')
    assert.equal((await runAgyOnce(oneshotDeps(off, bin), { prompt: '/etc/hosts check', cwd: dir })).ok, true)
    assert.equal(promptOf(log), '/etc/hosts check', 'a filesystem path is not a command')
    assert.equal((await runAgyOnce(oneshotDeps(on, bin), { prompt: '/swarm split the tests', cwd: dir })).ok, true)
    assert.ok(promptOf(log).startsWith('/swarm split the tests'), promptOf(log))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the bridge-less ban is prepended only on request and only while nativeSubagents is off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-oneshot-native-ban-'))
  try {
    const { bin, log } = makeFakeAgy(dir)
    const off = { ...defaultConfig(), suppressAgyAutoUpdate: false, nativeSubagents: false }
    const on = { ...off, nativeSubagents: true }

    assert.equal((await runAgyOnce(oneshotDeps(off, bin), { prompt: 'plain question', cwd: dir })).ok, true)
    assert.equal(promptOf(log), 'plain question', 'the ban is opt-in per call, not always on')

    assert.equal((await runAgyOnce(oneshotDeps(off, bin), { prompt: 'plain question', cwd: dir, banNativeSubagents: true })).ok, true)
    const banned = promptOf(log)
    assert.ok(banned.startsWith(BAN_HEAD), banned.slice(0, 120))
    assert.match(banned, /no bridged DSH\/SWS delegation tool/, 'this path has no bridge, so no tool may be advertised')
    for (const tool of ['invoke_subagent', 'browser_subagent', 'swarm', 'run_workflow']) {
      assert.ok(banned.includes(tool), 'the ban must name ' + tool)
    }
    assert.ok(banned.endsWith('plain question'), 'the ban is a prefix, the request stays at the tail')

    // A SAFE leading command keeps byte 0: the ban is appended after it, never before.
    assert.equal((await runAgyOnce(oneshotDeps(off, bin), { prompt: '/plan design auth', cwd: dir, banNativeSubagents: true })).ok, true)
    const planBanned = promptOf(log)
    assert.ok(planBanned.startsWith('/plan design auth\n\n'), planBanned.slice(0, 80))
    assert.match(planBanned, /no bridged DSH\/SWS delegation tool/)

    assert.equal((await runAgyOnce(oneshotDeps(on, bin), { prompt: 'plain question', cwd: dir, banNativeSubagents: true })).ok, true)
    assert.equal(promptOf(log), 'plain question', 'nativeSubagents: true never injects the ban')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy_ask refuses a native command and bans native subagents for plain prompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ask-native-'))
  try {
    const { bin, log } = makeFakeAgy(dir)
    const off = { ...defaultConfig(), suppressAgyAutoUpdate: false, permissionMode: 'plan' as const, nativeSubagents: false }
    const on = { ...off, nativeSubagents: true }
    const catalog = { source: 'fallback' as const, discoveredAt: 0, models: [] }
    const tool = (cfg: PluginConfig) => defineAgyAskTool({
      cfg: () => cfg, bin: () => bin, catalog: () => catalog,
    } as never) as unknown as { execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<string> }
    const exec = () => ({ signal: new AbortController().signal })

    await assert.rejects(tool(off).execute({ prompt: '/swarm split the tests' }, exec()), /nativeSubagents=false/)
    assert.equal(existsSync(log), false, 'the tool must not spawn agy for a refused command')

    assert.match(await tool(off).execute({ prompt: 'plain question' }, exec()), /^ok/,
      'the tool appends its conversation footer to a successful answer')
    assert.ok(promptOf(log).startsWith(BAN_HEAD), promptOf(log).slice(0, 120))
    assert.match(promptOf(log), /no bridged DSH\/SWS delegation tool/)

    // A safe leading command keeps byte 0 here too, with the ban right after it.
    assert.match(await tool(off).execute({ prompt: '/plan design auth' }, exec()), /^ok/)
    const askPlan = promptOf(log)
    assert.ok(askPlan.startsWith('/plan design auth\n\n'), askPlan.slice(0, 80))
    assert.match(askPlan, /no bridged DSH\/SWS delegation tool/)

    assert.match(await tool(off).execute({ prompt: '/plan design auth\nfocus on token refresh' }, exec()), /^ok/)
    const askPlanTwo = promptOf(log)
    assert.ok(askPlanTwo.startsWith('/plan design auth\n\n'), askPlanTwo.slice(0, 80))
    assert.match(askPlanTwo, /no bridged DSH\/SWS delegation tool/)
    assert.ok(askPlanTwo.endsWith('focus on token refresh'), 'the rest of the request stays at the tail')

    assert.match(await tool(on).execute({ prompt: 'plain question' }, exec()), /^ok/)
    assert.equal(promptOf(log), 'plain question', 'nativeSubagents: true leaves the ask prompt untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
