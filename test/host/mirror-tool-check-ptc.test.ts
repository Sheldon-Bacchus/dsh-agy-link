// mountHostTools registers `isMirrorToolAvailable`; under `mode: ptc` the
// mirror lives inside `run_code` bindings instead of the top-level tool list.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountHostTools } from '../../src/host/plugin-wiring.ts'

type MirrorCheck = (sessionId?: string) => boolean

interface HarnessOptions {
  get?: (name: string, scope?: unknown) => unknown
  selectBaseRoot?: (scope?: unknown) => unknown
  disposing?: boolean
  mirrorRegistered?: boolean
}

function mountHarness(options: HarnessOptions = {}): MirrorCheck {
  let mirrorCheck: MirrorCheck | undefined
  const agent = { id: 'agent-1' }
  const toolsSvc = {
    register: () => () => {},
    get: options.get ?? (() => undefined),
    selectBaseRoot: options.selectBaseRoot,
  }
  const sub = {
    get: (name: string) => (name === 'tools' ? toolsSvc : undefined),
    on: () => () => {},
  }
  const ctx = {
    inject: (_names: string[], fn: (s: typeof sub) => unknown) => { fn(sub) },
    get: (name: string) => (name === 'agents' ? { get: () => agent } : undefined),
  }
  const services = {
    getConfig: () => ({ enabled: true, askTool: false, imageTool: false }),
    bin: () => (options.mirrorRegistered === false ? null : 'agy'),
    version: () => '1.0.0',
    pool: {},
    catalog: {},
    imageService: {},
    runs: {},
    log: () => {},
    readEffortUnsupported: () => false,
    rememberEffortUnsupported: () => {},
    setMirrorToolCheck: (check: MirrorCheck) => { mirrorCheck = check },
  }
  mountHostTools(ctx as never, services as never, () => options.disposing === true)
  assert.ok(mirrorCheck, 'mountHostTools must register the mirror tool check')
  return mirrorCheck
}

test('native mode: top-level agy_tool is available', () => {
  const check = mountHarness({ get: (name) => (name === 'agy_tool' ? {} : undefined) })
  assert.equal(check('session-1'), true)
})

test('PTC mode: agy_tool binding under run_code base root counts as available', () => {
  const agent = { id: 'agent-1' }
  const seen: unknown[] = []
  const check = mountHarness({
    get: (name) => (name === 'run_code' ? {} : undefined),
    selectBaseRoot: (scope) => {
      seen.push(scope)
      assert.deepEqual(scope, agent)
      return { bindings: (s: unknown) => { assert.deepEqual(s, agent); return [{ name: 'run_code' }, { name: 'agy_tool' }] } }
    },
  })
  assert.equal(check('session-1'), true)
  assert.equal(seen.length, 1)
})

test('PTC mode: run_code without an agy_tool binding is unavailable', () => {
  const check = mountHarness({
    get: (name) => (name === 'run_code' ? {} : undefined),
    selectBaseRoot: () => ({ bindings: () => [{ name: 'run_code' }, { name: 'read_file' }] }),
  })
  assert.equal(check('session-1'), false)
})

test('PTC mode: missing selectBaseRoot, non-function bindings or non-array bindings are unavailable', () => {
  const get = (name: string) => (name === 'run_code' ? {} : undefined)
  assert.equal(mountHarness({ get })('session-1'), false)
  assert.equal(mountHarness({ get, selectBaseRoot: () => ({ bindings: 'not-a-function' }) })('session-1'), false)
  assert.equal(mountHarness({ get, selectBaseRoot: () => ({ bindings: () => null }) })('session-1'), false)
  assert.equal(mountHarness({ get, selectBaseRoot: () => ({}) })('session-1'), false)
})

test('a throwing tool lookup fails open as available', () => {
  const check = mountHarness({
    get: () => { throw new Error('lookup failed') },
  })
  assert.equal(check('session-1'), true)
})

test('disposing or mirror not registered is unavailable', () => {
  const get = (name: string) => (name === 'agy_tool' ? {} : undefined)
  assert.equal(mountHarness({ get, disposing: true })('session-1'), false)
  assert.equal(mountHarness({ get, mirrorRegistered: false })('session-1'), false)
})
