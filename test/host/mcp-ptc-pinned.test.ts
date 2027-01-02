// DSH 0.4 PTC root: the bridge must expose only the step-pinned inner
// bindings, verify the live outer run_code wrapper, and project confined
// schemas without the canonical per-call escalation pair.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildPtcCallProgram,
  hasConfinedEscalationArgs,
  omitSandboxParameters,
  registryGap,
  resolveBridgeCallTarget,
  resolveStepSchemas,
  strippedEscalationTools,
} from '../../src/host/mcp-ptc.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'

type PtcSchema = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const schema = (name: string, parameters: Record<string, unknown> = { type: 'object', properties: {} }): PtcSchema => ({
  name, description: name, parameters,
})

const ESCALATION = {
  sandbox_permissions: {
    type: 'string',
    enum: ['workspace-write', 'danger-full-access'],
    description: 'The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval.',
  },
  justification: {
    type: 'string',
    description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user\u2019s current request.',
  },
}

const escalatedReadParameters = {
  type: 'object',
  properties: { path: { type: 'string' }, ...ESCALATION },
  required: ['path', 'sandbox_permissions', 'justification'],
}

function makeFixture(options: {
  declaredBy?: boolean
  readParameters?: Record<string, unknown>
  pinned?: PtcSchema[]
  live?: PtcSchema[]
  runtime?: unknown
} = {}) {
  const agent = { session: { id: 'sess-pinned' } }
  const read = schema('read', options.readParameters ?? { type: 'object', properties: { path: { type: 'string' } } })
  const webFetch = schema('web_fetch')
  const wrapper = schema('run_code')
  const pinned = options.pinned ?? [read, webFetch]
  let live = options.live ?? [read, webFetch]
  let liveOuter: PtcSchema = wrapper
  const toolStep = {
    declarations: [wrapper],
    declares: (entry: { name: string }) => entry === wrapper,
  }
  const step = {
    agent,
    signal: new AbortController().signal,
    toolSet: { view: () => new Map<string, PtcSchema>([['run_code', wrapper]]) },
    schemas: [wrapper],
    toolStep,
  }
  const root = {
    bindings: (_scope?: unknown, forStep?: unknown) => forStep === toolStep ? [...pinned] : [...live],
    declaredBy: (selection?: unknown) => options.declaredBy !== false && selection === toolStep,
    ...(options.runtime !== undefined ? { options: { runtime: options.runtime } } : {}),
  }
  const calls: Array<{ calls: Array<{ id: string; name: string; arguments: string }> }> = []
  const svc = {
    selectBaseRoot: () => root,
    getAll: () => [liveOuter],
    execute: async (input: typeof calls[number]) => {
      calls.push(input)
      return { results: [{ callId: input.calls[0]!.id, result: { text: 'ok' } }] }
    },
  }
  return {
    agent, read, webFetch, pinned, step, svc, calls, toolStep,
    setLive: (next: PtcSchema[]) => { live = next },
    setOuter: (next: PtcSchema) => { liveOuter = next },
  }
}

test('pinned PTC root expands its inner bindings and keeps run_code out of the catalog', () => {
  const f = makeFixture()
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never).map(tool => tool.name), ['read', 'web_fetch'])
  assert.equal(registryGap(f.step as never, f.svc as never), false)
  assert.equal(registryGap(f.step as never, f.svc as never, 'read'), false)
  const call = resolveBridgeCallTarget(f.step as never, 'read', { path: 'a.txt' })
  assert.equal(call.name, 'run_code')
  assert.match((call.args as { code: string }).code, /JSON\.parse\(/)
})

test('replacing or revoking one pinned binding drops only that binding', () => {
  const f = makeFixture()
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never).map(tool => tool.name), ['read', 'web_fetch'])

  f.setLive([{ ...f.read }, f.webFetch])
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never).map(tool => tool.name), ['web_fetch'])

  f.setLive([])
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never), [])
  assert.equal(registryGap(f.step as never, f.svc as never), true)
})

test('a new live outer run_code wrapper fails the captured step closed', () => {
  const f = makeFixture()
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never).map(tool => tool.name), ['read', 'web_fetch'])

  f.setOuter(schema('run_code'))
  assert.deepEqual(resolveStepSchemas(f.step as never, f.svc as never), [])
  assert.equal(registryGap(f.step as never, f.svc as never), true)
})

test('declaredBy false and missing pinned bindings fail closed', () => {
  const undeclared = makeFixture({ declaredBy: false })
  assert.deepEqual(resolveStepSchemas(undeclared.step as never, undeclared.svc as never), [])
  assert.equal(registryGap(undeclared.step as never, undeclared.svc as never), true)

  const missing = makeFixture({ pinned: [] })
  assert.deepEqual(resolveStepSchemas(missing.step as never, missing.svc as never), [])
})

test('buildPtcCallProgram parses args as JSON and preserves an own __proto__ key', async () => {
  const args = JSON.parse('{"path":"a.txt","__proto__":{"polluted":true}}') as Record<string, unknown>
  assert.equal(Object.hasOwn(args, '__proto__'), true)
  const program = buildPtcCallProgram('read', args)
  assert.match(program.code, /JSON\.parse\(/)

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (tools: Record<string, (a: unknown) => Promise<unknown>>, inspect: (v: unknown) => void) => Promise<void>
  let received: Record<string, unknown> | undefined
  await new AsyncFunction('tools', 'inspect', program.code)(
    { read: async (value) => { received = value as Record<string, unknown>; return 'ok' } },
    () => {},
  )
  assert.equal(Object.hasOwn(received!, '__proto__'), true)
  assert.deepEqual(received!.__proto__, { polluted: true })
  assert.equal(Object.getPrototypeOf(received), Object.prototype)
  assert.equal(({} as { polluted?: boolean }).polluted, undefined)
})

test('confined projection removes only the canonical escalation fields', () => {
  const unconfined = makeFixture({ runtime: { sandboxMode: undefined }, readParameters: escalatedReadParameters })
  const kept = resolveStepSchemas(unconfined.step as never, unconfined.svc as never).find(tool => tool.name === 'read')!
  assert.deepEqual(kept.parameters, escalatedReadParameters)

  const confined = makeFixture({ runtime: { sandboxMode: 'workspace-write' }, readParameters: escalatedReadParameters })
  const projected = resolveStepSchemas(confined.step as never, confined.svc as never).find(tool => tool.name === 'read')!
  assert.deepEqual(projected.parameters, {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  })

  const onlyEscalation = {
    type: 'object',
    properties: { ...ESCALATION },
    required: ['sandbox_permissions', 'justification'],
  } as Record<string, unknown>
  const stripped = omitSandboxParameters(onlyEscalation)
  assert.deepEqual(stripped, { type: 'object', properties: {} })
  assert.equal('required' in stripped, false)

  const nonCanonical = {
    type: 'object',
    properties: {
      sandbox_permissions: { type: 'string', description: 'not a canonical escalation field' },
      justification: { type: 'string', description: 'also not canonical' },
    },
    required: ['sandbox_permissions', 'justification'],
  }
  assert.deepEqual(omitSandboxParameters(nonCanonical), nonCanonical)
})

test('confined projection strips auto-granted command and operation variants and keeps unrelated fields', () => {
  const autoGranted = (subject: string, justificationSubject: string) => ({
    sandbox_permissions: {
      type: 'string',
      enum: ['workspace-write', 'danger-full-access'],
      description: `The narrowest wider sandbox mode for a one-shot retry of the exact ${subject} the sandbox just denied; approval is auto-granted.`,
    },
    justification: {
      type: 'string',
      description: `Required with sandbox_permissions: one sentence for the user explaining why this exact ${justificationSubject} needs the wider access. Use the language of the user\u2019s current request.`,
    },
  })

  for (const [subject, justificationSubject] of [
    ['command', 'command'],
    ['operation', 'file operation'],
  ] as const) {
    const parameters = {
      type: 'object',
      properties: {
        custom_property: { type: 'boolean' },
        ...autoGranted(subject, justificationSubject),
      },
      required: ['sandbox_permissions', 'justification', 'custom_property'],
      additionalProperties: false,
    } as Record<string, unknown>
    assert.deepEqual(omitSandboxParameters(parameters), {
      type: 'object',
      properties: { custom_property: { type: 'boolean' } },
      required: ['custom_property'],
      additionalProperties: false,
    })
  }
})

test('confined escalation tracking is limited to canonical pairs, and own-key detection ignores inherited keys', () => {
  const confined = makeFixture({ runtime: { sandboxMode: 'workspace-write' }, readParameters: escalatedReadParameters })
  assert.deepEqual([...strippedEscalationTools(confined.step as never, confined.svc as never)], ['read'])

  const unconfined = makeFixture({ runtime: { sandboxMode: undefined }, readParameters: escalatedReadParameters })
  assert.equal(strippedEscalationTools(unconfined.step as never, unconfined.svc as never).size, 0)

  const custom = makeFixture({
    runtime: { sandboxMode: 'workspace-write' },
    readParameters: {
      type: 'object',
      properties: {
        sandbox_permissions: { type: 'string', description: 'custom sandbox mode' },
        justification: { type: 'string', description: 'custom note' },
      },
    },
  })
  assert.equal(strippedEscalationTools(custom.step as never, custom.svc as never).size, 0)

  assert.equal(hasConfinedEscalationArgs({ justification: 'own key' }), true)
  assert.equal(hasConfinedEscalationArgs(Object.create({ justification: 'inherited' })), false)
})

test('resolveBridgeCallTarget strips confined escalation args only when told to', () => {
  const f = makeFixture({ runtime: { sandboxMode: 'workspace-write' }, readParameters: escalatedReadParameters })
  const args = { path: 'a.txt', sandbox_permissions: 'workspace-write', justification: 'need wider access' }

  const kept = resolveBridgeCallTarget(f.step as never, 'read', args)
  assert.match((kept.args as { code: string }).code, /sandbox_permissions/)
  assert.match((kept.args as { code: string }).code, /justification/)

  const stripped = resolveBridgeCallTarget(f.step as never, 'read', args, true)
  const code = (stripped.args as { code: string }).code
  assert.match(code, /a\.txt/)
  assert.doesNotMatch(code, /sandbox_permissions|justification/)
})

async function callPinnedBridge(f: ReturnType<typeof makeFixture>, args: Record<string, unknown>) {
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => 'read',
    resolveStep: token => token === 'route-pinned' ? f.step as never : undefined,
    tools: () => f.svc as never,
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-pinned' },
      body: JSON.stringify({ dshName: 'read', arguments: args }),
    })
    const text = await res.text()
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* non-JSON success body */ }
    return { status: res.status, body }
  } finally {
    await bridge.close()
  }
}

test('confined bridge rejects forced canonical escalation args before dispatch', async () => {
  for (const forced of [
    { sandbox_permissions: 'workspace-write' },
    { justification: 'need wider access' },
    { sandbox_permissions: 'workspace-write', justification: 'need wider access' },
  ]) {
    const f = makeFixture({ runtime: { sandboxMode: 'workspace-write' }, readParameters: escalatedReadParameters })
    const res = await callPinnedBridge(f, { path: 'a.txt', ...forced })
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: 'confined escalation arguments are not allowed' })
    assert.equal(f.calls.length, 0)
  }
})

test('bridge keeps custom same-named fields confined and canonical fields unconfined', async () => {
  const custom = makeFixture({
    runtime: { sandboxMode: 'workspace-write' },
    readParameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        sandbox_permissions: { type: 'string', description: 'custom sandbox mode' },
        justification: { type: 'string', description: 'custom note' },
      },
    },
  })
  const customArgs = { path: 'a.txt', sandbox_permissions: 'custom', justification: 'custom' }
  const customRes = await callPinnedBridge(custom, customArgs)
  assert.equal(customRes.status, 200)
  assert.equal(custom.calls.length, 1)
  const customCode = (JSON.parse(custom.calls[0]!.calls[0]!.arguments) as { code: string }).code
  assert.match(customCode, /sandbox_permissions\\":\\"custom/)
  assert.match(customCode, /justification\\":\\"custom/)

  const unconfined = makeFixture({ runtime: { sandboxMode: undefined }, readParameters: escalatedReadParameters })
  const unconfinedRes = await callPinnedBridge(unconfined, {
    path: 'a.txt', sandbox_permissions: 'workspace-write', justification: 'need wider access',
  })
  assert.equal(unconfinedRes.status, 200)
  assert.equal(unconfined.calls.length, 1)
  const unconfinedCode = (JSON.parse(unconfined.calls[0]!.calls[0]!.arguments) as { code: string }).code
  assert.match(unconfinedCode, /sandbox_permissions\\":\\"workspace-write/)
  assert.match(unconfinedCode, /justification\\":\\"need wider access/)
})

test('bridge applies policy after pinned expansion and rejects raw run_code', async t => {
  const f = makeFixture({ runtime: { sandboxMode: undefined } })
  let allowlist = 'web_fetch'
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => allowlist,
    resolveStep: token => token === 'route-pinned' ? f.step as never : undefined,
    tools: () => f.svc as never,
  })
  t.after(async () => { await bridge.close() })
  const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-pinned' }
  const toolNames = async (): Promise<string[]> => {
    const res = await fetch(bridge.url + '/tools', { headers })
    assert.equal(res.status, 200)
    return ((await res.json()) as { tools: Array<{ dshName: string }> }).tools.map(tool => tool.dshName)
  }

  assert.deepEqual(await toolNames(), ['web_fetch'])
  allowlist = 'edit'
  assert.deepEqual(await toolNames(), [])
  const denied = await fetch(bridge.url + '/call', {
    method: 'POST', headers, body: JSON.stringify({ dshName: 'read', arguments: { path: 'a.txt' } }),
  })
  await denied.text()
  assert.equal(denied.status, 403)
  assert.equal(f.calls.length, 0)

  allowlist = 'read'
  const accepted = await fetch(bridge.url + '/call', {
    method: 'POST', headers, body: JSON.stringify({ dshName: 'read', arguments: { path: 'a.txt' } }),
  })
  assert.equal(accepted.status, 200)
  await accepted.text()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0]!.calls[0]!.name, 'run_code')
  assert.match(JSON.parse(f.calls[0]!.calls[0]!.arguments).code as string, /JSON\.parse\(/)

  allowlist = 'run_code,read'
  const raw = await fetch(bridge.url + '/call', {
    method: 'POST', headers, body: JSON.stringify({ dshName: 'run_code', arguments: { code: '1', description: 'raw' } }),
  })
  assert.equal(raw.status, 400)
  assert.deepEqual(await raw.json(), { error: 'bad tool name' })
  assert.equal(f.calls.length, 1)
})
