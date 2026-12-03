// ACP runtime gate for AGY-native black-box subagents (issue #258).
//
// The prompt ban alone is advisory: `auto`/`skip` permission modes would still
// authorize whatever agy asks for, and a slash command never reaches the prompt
// at all. This suite pins
//   1. the tool-identity classifier (structured names beat display titles, and a
//      bridged `mcp_*` tool is never mistaken for an AGY built-in),
//   2. the permission gate on a real `AcpProcess` (injected child, no spawn),
//   3. the per-session lease lifecycle: it survives a locally released turn and a
//      stale round can never disarm a newer one,
//   4. the `/aswarm`-style slash-command boundary.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AGY_NATIVE_GUARDED_TOOLS,
  AGY_NATIVE_SUBAGENT_TOOLS,
  blockedNativeSlashCommand,
  guardedToolOf,
  isBlockedNativeSubagentTool,
  nativeSubagentBlockedNotice,
  nativeSubagentToolOf,
} from '../../../src/common/subagent-guard.ts'
import { defaultConfig, type PermissionMode } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { NativeSubagentGate, NativeSubagentNoticeLog } from '../../../src/features/acp/native-subagent-gate.ts'
import { runAcpTurn, type AcpPromptOptions } from '../../../src/features/acp/turn.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

const ALLOW = { optionId: 'opt-allow', kind: 'allow_once' }
const DENY = { optionId: 'opt-deny', kind: 'reject_once' }
const TICK = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** A permission request as agy sends it: a human title, not a machine name. */
function permissionRequest(toolTitle: string, sessionId: string | null = 'sess-1'): Record<string, unknown> {
  return {
    ...(sessionId === null ? {} : { sessionId }),
    toolCall: { toolCallId: 'tc-1', title: toolTitle, kind: 'other' },
    options: [ALLOW, DENY],
  }
}

interface FakeAcp {
  proc: AcpProcess
  written: Array<Record<string, unknown>>
}

/**
 * An AcpProcess with an injected child: `writeLine` records the JSON-RPC answer
 * without spawning agy, and `handleServerRequest` stays the real code.
 */
function fakeAcp(permissionMode: PermissionMode): FakeAcp {
  const written: Array<Record<string, unknown>> = []
  const proc = new AcpProcess({ bin: 'agy', cwd: process.cwd(), permissionMode, preemptAutoUpdate: false })
  const internals = proc as unknown as { alive: boolean; child: unknown }
  internals.alive = true
  internals.child = {
    stdin: {
      write: (chunk: string) => {
        written.push(JSON.parse(chunk) as Record<string, unknown>)
        return true
      },
    },
  }
  return { proc, written }
}

/** Deliver one `session/request_permission` and return the outcome we answered. */
function answerPermission(fake: FakeAcp, params: Record<string, unknown>): unknown {
  const internals = fake.proc as unknown as {
    handleServerRequest: (id: string, method: string, params: Record<string, unknown>) => void
  }
  internals.handleServerRequest('srv-perm-1', 'session/request_permission', params)
  const last = fake.written.at(-1)
  assert.ok(last !== undefined, 'the client must answer every server request')
  const result = last.result as Record<string, unknown> | undefined
  assert.ok(result !== undefined, 'a permission request must answer with a result, not an error')
  return result.outcome
}

const ALLOWED = { outcome: 'selected', optionId: ALLOW.optionId }
const DENIED = { outcome: 'selected', optionId: DENY.optionId }
const CANCELLED = { outcome: 'cancelled' }

test('every AGY-native orchestration tool is guarded, not just the four subagents', () => {
  assert.equal(AGY_NATIVE_SUBAGENT_TOOLS.size, 4)
  assert.equal(AGY_NATIVE_GUARDED_TOOLS.size, 6, 'the 4 subagent tools plus swarm and run_workflow')
  for (const name of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', 'swarm', 'run_workflow']) {
    assert.equal(isBlockedNativeSubagentTool(name, false), true, name)
    assert.equal(isBlockedNativeSubagentTool(name, true), false, name + ' stays allowed by default')
  }
  assert.equal(isBlockedNativeSubagentTool('Invoke_Subagent', false), true, 'identity matching is case-insensitive')
  assert.equal(isBlockedNativeSubagentTool('read_file', false), false)
  assert.equal(isBlockedNativeSubagentTool('', false), false)
  assert.equal(nativeSubagentToolOf('mcp_dsh-tools-4242_subagent'), null, 'a bridged name is never an AGY built-in')
})

test('a structured tool name is authoritative: bridged names are never blocked', () => {
  // DSH's own bridged subagent, whose title mentions the AGY tool it replaces.
  assert.equal(guardedToolOf({ name: 'mcp_dsh-tools-1_subagent', title: 'invoke_subagent' }), null)
  assert.equal(guardedToolOf({ toolName: 'mcp_dsh-tools-1_subagent', toolCall: { title: 'swarm the work' } }), null)
  // A structured name outranks a misleading title in both directions.
  assert.equal(guardedToolOf({ name: 'read_file', title: 'invoke_subagent: read it' }), null)
  assert.equal(guardedToolOf({ name: 'read_file', toolCall: { name: 'swarm' } }), 'swarm', 'a nested structured name still counts')
  assert.equal(guardedToolOf({ toolCall: { toolName: 'browser_subagent' } }), 'browser_subagent')
})

test('display-only labels are matched on their leading token, with no bridge exemption', () => {
  assert.equal(guardedToolOf({ title: 'invoke_subagent: run the build' }), 'invoke_subagent')
  assert.equal(guardedToolOf({ title: 'calling swarm' }), 'swarm')
  assert.equal(guardedToolOf({ title: 'swarm' }), 'swarm')
  assert.equal(guardedToolOf({ toolCall: { title: 'run_workflow (3 steps)' } }), 'run_workflow')
  assert.equal(guardedToolOf({ kind: 'browser_subagent' }), 'browser_subagent')
  // A bare title is NOT exempt for looking like a bridge name (there is no
  // machine identity to trust), but a later mention is not a leading token.
  assert.equal(guardedToolOf({ title: 'mcp_ invoke_subagent' }), null, 'the name is not the leading token')
  assert.equal(guardedToolOf({ title: 'mcp_invoke_subagent' }), null, 'an unseparated name is not a tool label')
  assert.equal(guardedToolOf({ title: 'please run invoke_subagent later' }), null)
  assert.equal(guardedToolOf({ title: 'read_file' }), null)
  assert.equal(guardedToolOf({}), null)
})

test('a blocked session denies every guarded tool in EVERY permission mode', () => {
  for (const mode of ['auto', 'skip', 'accept-edits', 'plan'] as PermissionMode[]) {
    const fake = fakeAcp(mode)
    fake.proc.nativeGuard.arm('sess-1')
    for (const tool of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', 'swarm', 'run_workflow']) {
      assert.deepEqual(answerPermission(fake, permissionRequest(tool)), DENIED, `${mode}/${tool}`)
    }
  }
})

test('an unknown session id fails closed instead of being string-coerced', () => {
  for (const mode of ['auto', 'skip'] as PermissionMode[]) {
    const fake = fakeAcp(mode)
    // No arming at all: the request is still unattributable, so it must not be allowed.
    assert.deepEqual(answerPermission(fake, permissionRequest('read_file', null)), CANCELLED, mode + ' without sessionId')
    assert.deepEqual(answerPermission(fake, { sessionId: 42, toolCall: { title: 'read_file' }, options: [ALLOW] }), CANCELLED, mode + ' with a non-string sessionId')
    assert.deepEqual(answerPermission(fake, { sessionId: '  ', toolCall: { title: 'read_file' }, options: [ALLOW] }), CANCELLED, mode + ' with a blank sessionId')
  }
})

test('the guard is per session: other sessions, ordinary and bridged tools keep their mode', () => {
  const fake = fakeAcp('auto')
  fake.proc.nativeGuard.arm('sess-1')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent', 'sess-2')), ALLOWED, 'another session is untouched')
  assert.deepEqual(answerPermission(fake, permissionRequest('read_file')), ALLOWED, 'ordinary tools stay allowed')
  assert.deepEqual(answerPermission(fake, permissionRequest('mcp_dsh-tools-4242_subagent')), ALLOWED, 'bridged DSH tools stay allowed')
  const denyFree = { sessionId: 'sess-1', toolCall: { title: 'swarm' }, options: [ALLOW] }
  assert.deepEqual(answerPermission(fake, denyFree), CANCELLED, 'no deny option means cancel, never allow')
})

test('a stale lease token never disarms a newer round', () => {
  const gate = new NativeSubagentGate()
  const first = gate.arm('s')
  const second = gate.arm('s')
  assert.notEqual(first, second)
  gate.release('s', first)
  assert.equal(gate.isArmed('s'), true, 'the older round settling late must not disarm the newer one')
  gate.release('s', second)
  assert.equal(gate.isArmed('s'), false)
  gate.release('s', 0)
  gate.release('', 1)
  assert.equal(gate.isArmed(''), false, 'a round that never armed (nativeSubagents: true) releases token 0 harmlessly')
})

test('overlapping rounds keep every lease: settling one leaves the other guarded', () => {
  const fake = fakeAcp('auto')
  const first = fake.proc.nativeGuard.arm('sess-1')
  const second = fake.proc.nativeGuard.arm('sess-1')
  assert.notEqual(first, second)
  fake.proc.nativeGuard.release('sess-1', second)
  assert.equal(fake.proc.nativeGuard.isArmed('sess-1'), true, 'the older round is still in flight')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), DENIED)
  fake.proc.nativeGuard.release('sess-1', first)
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED)
})

test('a round that aborts before dispatch releases only its own lease', async () => {
  const fake = fakeAcp('auto')
  const older = fake.proc.nativeGuard.arm('sess-1')
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(
    fake.proc.prompt({
      sessionId: 'sess-1', text: 'go', timeoutMs: 1_000, signal: ctrl.signal, nativeSubagents: false, onUpdate: () => {},
    }),
    /aborted/,
  )
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), DENIED, 'the older in-flight round stays guarded')
  fake.proc.nativeGuard.release('sess-1', older)
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED)
})

test('an opaque session id is matched exactly, without trimming the key', () => {
  const fake = fakeAcp('auto')
  fake.proc.nativeGuard.arm(' sid-1 ')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent', ' sid-1 ')), DENIED, 'the raw id must find its lease')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent', 'sid-1')), ALLOWED, 'a trimmed id is a different session')
})

test('a failed close never clears in-flight prompt leases', async () => {
  const fake = fakeAcp('auto')
  const lease = fake.proc.nativeGuard.arm('sess-1')
  const internals = fake.proc as unknown as { request: () => Promise<Record<string, unknown>> }
  internals.request = async () => { throw new Error('session/close timed out after 10000ms') }
  await fake.proc.closeSession('sess-1')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), DENIED, 'the lease outlives a failed close')
  fake.proc.nativeGuard.release('sess-1', lease)
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED)
})

test('a close on a dead process clears its leases', async () => {
  const fake = fakeAcp('auto')
  fake.proc.nativeGuard.arm('sess-1')
  ;(fake.proc as unknown as { alive: boolean }).alive = false
  await fake.proc.closeSession('sess-1')
  assert.equal(fake.proc.nativeGuard.isArmed('sess-1'), false, 'a dead process cannot answer: no lease may survive it')
})

test('a closing session stays blocked until the close RPC settled', () => {
  const gate = new NativeSubagentGate()
  gate.beginClose('s')
  assert.equal(gate.denies('s', { toolCall: { name: 'invoke_subagent' } }), true)
  gate.finishClose('s')
  assert.equal(gate.denies('s', { toolCall: { name: 'invoke_subagent' } }), false)
})

test('closeSession keeps denying until session/close settles', async () => {
  const fake = fakeAcp('auto')
  let settleClose: (res: Record<string, unknown>) => void = () => {}
  const closing = new Promise<Record<string, unknown>>((resolve) => { settleClose = resolve })
  const internals = fake.proc as unknown as { request: () => Promise<Record<string, unknown>> }
  internals.request = () => closing
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED, 'nothing armed yet')
  const done = fake.proc.closeSession('sess-1')
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), DENIED, 'closing is still blocked')
  settleClose({})
  await done
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED, 'released only after the RPC')
})

test('the lease survives a locally released turn and ends with the RPC', async () => {
  const fake = fakeAcp('auto')
  let settleRpc: (res: Record<string, unknown>) => void = () => {}
  const rpc = new Promise<Record<string, unknown>>((resolve) => { settleRpc = resolve })
  const internals = fake.proc as unknown as { request: () => Promise<Record<string, unknown>> }
  internals.request = () => rpc
  const turn = fake.proc.prompt({
    sessionId: 'sess-1', text: 'go', timeoutMs: 20, idleTimeoutMs: 20, nativeSubagents: false, onUpdate: () => {},
  })
  await assert.rejects(turn, /timed out/)
  // agy is still mid-round: a permission request arriving now must still be denied.
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), DENIED, 'late request after a local timeout')
  settleRpc({ stopReason: 'end_turn' })
  await TICK()
  assert.deepEqual(answerPermission(fake, permissionRequest('invoke_subagent')), ALLOWED, 'released on the RPC settle')
})

test('a prompt that never reaches the wire releases its lease immediately', async () => {
  const gate = new NativeSubagentGate()
  let settledCalls = 0
  const host = {
    subscribeSession: () => () => {},
    cancelSession: () => {},
    request: (): Promise<Record<string, unknown>> => { throw new Error('agy acp process is not running') },
    nativeGuard: gate,
  }
  await assert.rejects(
    runAcpTurn(host, {
      sessionId: 'sess-x', text: 'hi', timeoutMs: 1_000, nativeSubagents: false, onUpdate: () => {},
      onRpcSettled: () => { settledCalls += 1 },
    }),
    /not running/,
  )
  assert.equal(gate.isArmed('sess-x'), false)
  assert.equal(settledCalls, 1, 'onRpcSettled fires exactly once even without a request')
})

test('the slash-command boundary catches native orchestration forwards', () => {
  // The helper sees the AGY-side command that would be forwarded (`/aswarm`
  // forwards `swarm`); the DSH command layer is pinned in the integration test.
  for (const cmd of ['swarm', '/swarm', '/teamwork', 'BROWSER', 'run_workflow', '/subagent', '/invoke_subagent', '/define_subagent', '/manage_subagents', '/browser_subagent', '/review_subagent', '/my-custom_subagent']) {
    assert.notEqual(blockedNativeSlashCommand(cmd, false), null, cmd + ' must be refused while nativeSubagents is false')
  }
  for (const safe of ['/plan', '/compact', 'deep-review module-a', '', 'list', 'help']) {
    assert.equal(blockedNativeSlashCommand(safe, false), null, safe + ' must stay forwardable')
  }
  assert.equal(blockedNativeSlashCommand('/aswarm split tests', true), null, 'nativeSubagents: true keeps the native swarm')
})

test('a blocked tool_call yields ONE dedupable, honest diagnostic step', () => {
  const update = { sessionUpdate: 'tool_call', toolCallId: 'tc-9', title: 'invoke_subagent: audit the repo' }
  const notice = nativeSubagentBlockedNotice(update, false)
  assert.equal(notice?.tool, 'invoke_subagent', 'the notice names the canonical tool, not the free-form title')
  assert.equal(notice?.key, 'agy-native-subagent-blocked-invoke_subagent')
  assert.match(notice?.text ?? '', /nativeSubagents=false/)
  assert.match(notice?.text ?? '', /检测到受限原生工具调用尝试: invoke_subagent/)
  // Honest wording: the log reports the ATTEMPT, never an observed denial.
  assert.match(notice?.text ?? '', /仅在收到 ACP 权限回调时拒绝/)
  assert.match(notice?.text ?? '', /不代表已观察到拒绝结果/)
  assert.equal(nativeSubagentBlockedNotice({ ...update, sessionUpdate: 'tool_call_update' }, false), null)
  assert.equal(nativeSubagentBlockedNotice({ sessionUpdate: 'agent_message_chunk' }, false), null)
  assert.equal(nativeSubagentBlockedNotice({ sessionUpdate: 'tool_call', name: 'mcp_dsh-tools-1_subagent' }, false), null)
  assert.equal(nativeSubagentBlockedNotice(update, true), null)

  const log = new NativeSubagentNoticeLog()
  const first = log.take(update, false)
  assert.equal(first?.kind, 'step')
  assert.equal(first?.stepKind, 'subagent')
  assert.equal(first?.state, 'DONE')
  assert.deepEqual(first?.raw, { kind: 'native-subagent-guard', tool: 'invoke_subagent' })
  assert.equal(log.take(update, false), null, 'a retried call is reported once per round')
  assert.equal(log.take({ ...update, title: 'swarm' }, false)?.stepKey, 'agy-native-subagent-blocked-swarm', 'a different tool still reports')
})

// ---- image exemption (Minor 2) ---------------------------------------------

const NATIVE_MOCK = "// Minimal `agy acp` stand-in: one `invoke_subagent` tool call, then a normal end_turn.\nimport { createInterface } from 'node:readline'\nconst rl = createInterface({ input: process.stdin, crlfDelay: Infinity })\nfunction send(obj) { process.stdout.write(JSON.stringify(obj) + String.fromCharCode(10)) }\nrl.on('line', (line) => {\n  const trimmed = line.trim()\n  if (!trimmed) return\n  let msg\n  try { msg = JSON.parse(trimmed) } catch { return }\n  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return }\n  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-native-1' } }); return }\n  if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }); return }\n  if (msg.method === 'session/close') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return }\n  if (msg.method !== 'session/prompt') return\n  const sid = msg.params.sessionId\n  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-native', name: 'invoke_subagent', status: 'in_progress' } } })\n  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } })\n  send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })\n})"

/** A mock agy acp that reports one `invoke_subagent` tool call per prompt. */
function mockAcpBin(dir: string): string {
  const bin = join(dir, 'mock-acp-native.mjs')
  writeFileSync(bin, NATIVE_MOCK, 'utf8')
  return bin
}

/** Windows keeps the cwd locked for a moment after the child dies: retry the removal. */
async function cleanupDir(dir: string): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      return
    } catch (e) {
      const code = (e as { code?: string }).code
      if (Date.now() >= deadline || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')) throw e
      await new Promise((r) => setTimeout(r, 100))
    }
  }
}

async function waitSettled(rec: { isSettled?: boolean }, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (rec.isSettled !== true && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
}

test('an image turn is exempt: ACP neither arms the gate nor warns about native subagents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-native-image-'))
  const bin = mockAcpBin(dir)
  const flags: Array<boolean | undefined> = []
  const arms: string[] = []
  const originalPrompt = AcpProcess.prototype.prompt
  const originalArm = NativeSubagentGate.prototype.arm
  AcpProcess.prototype.prompt = function spy(this: AcpProcess, opts: AcpPromptOptions) {
    flags.push(opts.nativeSubagents)
    return originalPrompt.call(this, opts)
  }
  NativeSubagentGate.prototype.arm = function spy(this: NativeSubagentGate, sessionId: string) {
    arms.push(sessionId)
    return originalArm.call(this, sessionId)
  }
  const cfg = { ...defaultConfig(), transport: 'acp' as const, permissionMode: 'auto' as const, nativeSubagents: false }
  const pool = new AcpSessionPool({ bin: () => bin, cfg: () => cfg })
  const deps = {
    acquire: async () => () => {},
    runs: new RunRegistry(),
    store: undefined as never,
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
  } as unknown as AttemptDeps
  const input = (isImage: boolean): AttemptInput => ({
    cfg, bin, permissionMode: 'auto', sessionKey: 'sess-native-image', workspaceRoot: dir,
    isAux: false, account: undefined, prompt: 'draw a lighthouse', model: 'gemini-3.8-flash',
    activeModel: 'gemini-3.8-flash', effort: 'medium', addDirs: [], persistBinding: false,
    binding: undefined, messages: [], newlySentImageIds: [], sessionAccountKey: 'sess-native-image',
    family: 'google', signal: undefined, agyOnEvent: undefined, sandbox: false, agent: '',
    ...(isImage ? { isImage: true } : {}),
  })
  const slot = (): AttemptSlot => ({ releaseOnce: () => {}, armHandoff: () => null })
  try {
    const image = await runAcpAttempt(pool, deps, input(true), slot())
    assert.ok(image !== null, 'the image attempt must stream')
    await waitSettled(image)
    assert.equal(flags[0], true, 'an image turn passes nativeSubagents: true')
    assert.deepEqual(arms, [], 'an image turn must not arm the gate (image-generator stays exempt)')

    const chat = await runAcpAttempt(pool, deps, input(false), slot())
    assert.ok(chat !== null)
    await waitSettled(chat)
    assert.equal(flags[1], false, 'a normal turn passes nativeSubagents: false')
    assert.equal(arms.length, 1, 'a guarded turn arms the gate exactly once per prompt')
  } finally {
    AcpProcess.prototype.prompt = originalPrompt
    NativeSubagentGate.prototype.arm = originalArm
    pool.dispose()
    await cleanupDir(dir)
  }
})

