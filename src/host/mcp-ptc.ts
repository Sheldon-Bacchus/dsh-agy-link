// PTC entry selection and dispatch for the reverse MCP bridge. Legacy DSH
// exposes bindings through a filtered toolSet. Registry-based DSH exposes
// run_code alone; only the step-pinned inner bindings may cross the bridge.
import { isDeepStrictEqual } from 'node:util'
import type { MediaRefLike } from '../common/media-types.ts'

export type PtcStepSchemas = Array<{ name: string; description: string; parameters: Record<string, unknown>; _meta?: Record<string, unknown> }>

export interface PtcStepToolSet {
  view(scope?: unknown): ReadonlyMap<string, unknown>
}

interface PtcStepToolSelection {
  declares?(entry: { name: string }): boolean
}

export interface PtcStepLike {
  agent: unknown
  toolStep?: PtcStepToolSelection
  toolSet: PtcStepToolSet
  schemas: PtcStepSchemas
}

interface PtcRuntimeLike {
  readonly sandboxMode?: unknown
}

interface PtcRootLike {
  bindings?(scope?: unknown, toolStep?: unknown): unknown
  declaredBy?(toolStep?: unknown): unknown
  options?: { readonly runtime?: PtcRuntimeLike }
  runtime?: PtcRuntimeLike
  ctx?: { get?(name: string): unknown }
}

export interface PtcToolsServiceView {
  schemas?(scope?: unknown, toolSet?: PtcStepToolSet): PtcStepSchemas
  getAll?(scope?: unknown): ReadonlyArray<PtcStepSchemas[number]>
  selectBaseRoot?(scope?: unknown): unknown
  ctx?: { get?(name: string): unknown }
}

/** Project public root entries only. Execution callbacks and registry metadata stay in DSH. */
export function hostToolSchemas(svc: PtcToolsServiceView, agent: unknown): PtcStepSchemas {
  if (svc.getAll) return svc.getAll(agent).map(({ name, description, parameters }) => ({ name, description, parameters }))
  if (svc.schemas) return svc.schemas(agent)
  throw new Error('DSH tools service has no registry or schema reader')
}

export function isPtcCollapsedSchemas(schemas: readonly { name: string }[] | undefined): boolean {
  // Only the FOLDED shape counts: `[run_code]` and nothing else. A normal step
  // that happens to include `run_code` alongside its real tools is not PTC.
  return Boolean(schemas && schemas.length === 1 && schemas[0]?.name === 'run_code')
}

export function isPtcRootMode(step: PtcStepLike, svc: PtcToolsServiceView | undefined): boolean {
  return Boolean(step.toolStep) && isPtcCollapsedSchemas(step.schemas) && typeof svc?.selectBaseRoot === 'function'
}

const PTC_ESCALATION_TARGETS = ['workspace-write', 'danger-full-access'] as const

function sandboxPermissionsDescription(subject: string, autoGranted = false): string {
  const outcome = autoGranted ? 'approval is auto-granted.' : 'the retry asks the user for approval.'
  return `The narrowest wider sandbox mode for a one-shot retry of the exact ${subject} the sandbox just denied; ${outcome}`
}

function sandboxJustificationDescription(subject: string): string {
  return `Required with sandbox_permissions: one sentence for the user explaining why this exact ${subject} needs the wider access. Use the language of the user\u2019s current request.`
}

function escalationPair(permissions: string, justification: string): {
  sandbox_permissions: { type: string; enum: string[]; description: string }
  justification: { type: string; description: string }
} {
  return {
    sandbox_permissions: { type: 'string', enum: [...PTC_ESCALATION_TARGETS], description: permissions },
    justification: { type: 'string', description: justification },
  }
}

// Mirrors @deepseek-ai/dsh-sandbox ESCALATION_SCHEMA_FIELDS. The bridge must
// not depend on another host package at runtime, so the canonical shapes are
// kept locally and compared structurally. Deployed DSH 0.4 builds also rewrite
// the command/operation permission-detail suffix to "approval is auto-granted.",
// so both observed canonical variants are matched exactly.
const PTC_ESCALATION_SCHEMA_FIELDS = {
  command: escalationPair(
    sandboxPermissionsDescription('command'),
    sandboxJustificationDescription('command'),
  ),
  commandAutoGranted: escalationPair(
    sandboxPermissionsDescription('command', true),
    sandboxJustificationDescription('command'),
  ),
  operation: escalationPair(
    sandboxPermissionsDescription('operation'),
    sandboxJustificationDescription('file operation'),
  ),
  operationAutoGranted: escalationPair(
    sandboxPermissionsDescription('operation', true),
    sandboxJustificationDescription('file operation'),
  ),
  program: escalationPair(
    'Wider sandbox mode for this complete program execution; requires justification and approval.',
    'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user\u2019s current request.',
  ),
} as const

function hasCanonicalEscalationFields(parameters: Record<string, unknown>): boolean {
  const raw: unknown = parameters
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const properties = parameters.properties
  if (parameters.type !== 'object' || typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return false
  }
  const propRecord = properties as Record<string, unknown>
  return Object.values(PTC_ESCALATION_SCHEMA_FIELDS).some(expected =>
    isDeepStrictEqual(propRecord.sandbox_permissions, expected.sandbox_permissions)
    && isDeepStrictEqual(propRecord.justification, expected.justification),
  )
}

/**
 * Align with DSH 0.4 `projectBindingSchema` confinement: drop the canonical
 * per-call escalation pair when a confined PTC runtime hides those fields.
 * Unrelated `sandbox_permissions`/`justification` properties are preserved.
 */
export function omitSandboxParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  if (!hasCanonicalEscalationFields(parameters)) return parameters
  const propRecord = parameters.properties as Record<string, unknown>
  const nextProperties = { ...propRecord }
  delete nextProperties.sandbox_permissions
  delete nextProperties.justification
  const nextRequired = Array.isArray(parameters.required)
    ? (parameters.required as string[]).filter(name => name !== 'sandbox_permissions' && name !== 'justification')
    : undefined
  const next: Record<string, unknown> = { ...parameters, properties: nextProperties }
  if (nextRequired !== undefined && nextRequired.length > 0) next.required = nextRequired
  else delete next.required
  return next
}

function ptcRuntime(root: PtcRootLike, svc: PtcToolsServiceView | undefined): PtcRuntimeLike | undefined {
  const direct = root.options?.runtime ?? root.runtime
  if (direct && typeof direct === 'object') return direct
  for (const owner of [root, svc]) {
    const ctx = owner && typeof owner === 'object' ? owner.ctx : undefined
    if (typeof ctx?.get !== 'function') continue
    try {
      const runtime = ctx.get.call(ctx, 'ptcRuntime')
      if (runtime && typeof runtime === 'object') return runtime as PtcRuntimeLike
    } catch {
      // The runtime service is absent in synthetic hosts/tests.
      continue
    }
  }
  return undefined
}

function ptcConfines(root: PtcRootLike, svc: PtcToolsServiceView | undefined): boolean {
  const runtime = ptcRuntime(root, svc)
  // No discoverable runtime means no proof this surface is unconfined.
  if (!runtime) return true
  try {
    return runtime.sandboxMode !== undefined
  } catch {
    return true
  }
}

function projectPinnedSchema(tool: PtcStepSchemas[number], confine: boolean): PtcStepSchemas[number] {
  const projected: PtcStepSchemas[number] = {
    name: tool.name,
    description: tool.description,
    parameters: confine ? omitSandboxParameters(tool.parameters) : tool.parameters,
  }
  if (tool._meta) projected._meta = tool._meta
  return projected
}

interface PtcBindingState {
  readonly pinned: readonly string[]
  readonly schemas: PtcStepSchemas
  readonly strippedEscalationTools: ReadonlySet<string>
}

function ptcBindingState(step: PtcStepLike, svc: PtcToolsServiceView): PtcBindingState | undefined {
  if (!step.toolStep || !isPtcCollapsedSchemas(step.schemas) || typeof svc.selectBaseRoot !== 'function') return undefined
  try {
    const root = svc.selectBaseRoot(step.agent) as PtcRootLike | undefined
    if (!root || typeof root.bindings !== 'function' || typeof root.declaredBy !== 'function') return undefined
    if (root.declaredBy(step.toolStep) !== true) return undefined
    // A PTC root entry may be wrapped by a new host registry generation. The
    // captured step must still declare the exact live run_code wrapper; binding
    // declaredBy/origin lineage alone would accept the stale wrapper.
    const liveOuter = svc.getAll?.(step.agent)?.find(tool => tool?.name === 'run_code')
    if (!liveOuter || step.toolStep.declares?.(liveOuter) !== true) return undefined
    if (step.toolSet.view(step.agent).get('run_code') !== liveOuter) return undefined

    const pinned = root.bindings(step.agent, step.toolStep)
    const live = root.bindings(step.agent)
    if (!Array.isArray(pinned) || !Array.isArray(live)) return undefined
    const current = new Map(live.map(tool => [tool?.name, tool]))
    const named = pinned.filter((tool): tool is PtcStepSchemas[number] =>
      typeof tool?.name === 'string' && tool.name !== '' && tool.name !== 'run_code')
    const confine = ptcConfines(root, svc)
    const kept = named.filter(tool => current.get(tool.name) === tool)
    return {
      pinned: named.map(tool => tool.name),
      schemas: kept.map(tool => projectPinnedSchema(tool, confine)),
      strippedEscalationTools: new Set(
        confine ? kept.filter(tool => hasCanonicalEscalationFields(tool.parameters)).map(tool => tool.name) : [],
      ),
    }
  } catch {
    return undefined
  }
}

/** Pinned bindings whose canonical escalation pair was hidden by confined projection. */
export function strippedEscalationTools(step: PtcStepLike, svc: PtcToolsServiceView): ReadonlySet<string> {
  if (!isPtcRootMode(step, svc)) return new Set()
  return ptcBindingState(step, svc)?.strippedEscalationTools ?? new Set()
}

function liveRegistryEntries(step: PtcStepLike, getAll: NonNullable<PtcToolsServiceView['getAll']>): PtcStepSchemas {
  const pinned = step.toolSet.view(step.agent)
  const live = new Map(getAll(step.agent).map(entry => [entry.name, entry]))
  return step.schemas.filter(({ name }) => {
    const entry = pinned.get(name)
    return entry !== undefined && live.get(name) === entry
  })
}

/** A replacement needs a new step. An intentionally filtered catalog does not. */
export function registryGap(step: PtcStepLike, svc: PtcToolsServiceView, target?: string): boolean {
  if (isPtcRootMode(step, svc)) {
    const state = ptcBindingState(step, svc)
    if (!state) return true
    if (target === undefined) return !state.schemas.length
    return state.pinned.includes(target) && !state.schemas.some(tool => tool.name === target)
  }
  if (!svc.getAll || !step.schemas.length) return false
  const live = liveRegistryEntries(step, svc.getAll.bind(svc))
  return !live.length || (target !== undefined && step.schemas.some(t => t.name === target) && !live.some(t => t.name === target))
}

/** Only legacy toolSet hosts apply the bridge's denylist to the program's SDK bindings. */
export function resolveStepSchemas(
  step: PtcStepLike | undefined,
  svc: PtcToolsServiceView | undefined,
): PtcStepSchemas {
  if (!step) return []
  if (isPtcRootMode(step, svc)) return ptcBindingState(step, svc as PtcToolsServiceView)?.schemas ?? []
  const entries = svc?.getAll ? liveRegistryEntries(step, svc.getAll.bind(svc)) : legacySchemas(step, svc)
  return step.toolStep || svc?.getAll ? entries.filter(tool => tool.name !== 'run_code') : entries
}

function legacySchemas(step: PtcStepLike, svc: PtcToolsServiceView | undefined): PtcStepSchemas {
  if (!isPtcCollapsedSchemas(step.schemas) || !svc?.schemas) return step.schemas
  try {
    const unfolded = svc.schemas(step.agent, step.toolSet)
    if (Array.isArray(unfolded) && unfolded.length > 0) {
      // Never widen past what this step admits: `run_code` is an executor, not
      // a licence to call a tool the step did not declare.
      const admitted = new Set(step.toolSet.view(step.agent).keys())
      const filtered = unfolded.filter(tool => admitted.has(tool.name))
      if (filtered.length > 0) return filtered
    }
  } catch {
    // Host tools service may not accept (agent, toolSet) in older versions or mocks.
  }
  return step.schemas
}

export const DEFAULT_PTC_CONFLICT_RETRY_DELAYS_MS: readonly number[] = [40, 80, 160, 320, 500]

const PTC_CONFLICT_RE = /PTC_RUNTIME_CONFLICT|persistent PTC does not accept concurrent runs/i
const STALE_PTC_TOOL_RE = /\btools(?:\.[A-Za-z0-9_$]+|\[['"][^'"]+['"]\])\s+is not a function|unknown tool|Cannot read properties of undefined\s*\(reading\s+['"]?(?:tools|call)/i

const ptcQueues = new WeakMap<object, Promise<void>>()

function waitGateOrAbort(prev: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const done = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    void prev.then(done, done)
  })
}

/**
 * Serialize `run_code` dispatches per DSH `agent` (`stateOwner`) so parallel
 * bridged MCP calls never collide on `ProgramWorker.assertIdle()`.
 */
export async function runSerializedPtc<T>(
  owner: unknown,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) {
    return fn()
  }
  const key = owner as object
  const prev = ptcQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const nextTail = prev.then(() => gate, () => gate)
  ptcQueues.set(key, nextTail)
  let acquired = false
  try {
    await waitGateOrAbort(prev, signal)
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    acquired = true
    return await fn()
  } finally {
    release()
    // When the wait itself is aborted, `nextTail` stays linked behind `prev`
    // (resolving only after the active holder finishes) so a later caller
    // cannot run concurrently with it. WeakMap makes the residue free.
    if (acquired && ptcQueues.get(key) === nextTail) ptcQueues.delete(key)
  }
}

/**
 * Wait (bounded) for the serialized PTC chain of `owner` to settle.
 *
 * A user abort can leave a `run_code` dispatch that emits its
 * `tool/ptc-dispatch` event *after* the host already wrote `turn/end`, which
 * makes DSH v4 refuse the session (`tool/ptc-dispatch is outside an open
 * turn`, issue #304). Draining before `generate()` returns keeps the event
 * inside the turn.
 */
export async function drainPtcQueue(owner: unknown, timeoutMs = 3_000): Promise<void> {
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return
  const key = owner as object
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    const tail = ptcQueues.get(key)
    if (tail === undefined) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      tail.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); timer.unref?.() }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (ptcQueues.get(key) === tail) return
  }
}

export function isPtcConflictError(err: unknown, settled: unknown, text: string): boolean {
  if (err !== undefined && PTC_CONFLICT_RE.test(err instanceof Error ? err.message : String(err))) return true
  // A SUCCESSFUL result may quote the marker (reading this repo's changelog or
  // the issue that introduced it). Only an error result can be a real conflict,
  // otherwise the bridge retried good calls and wrote duplicate subCallIds
  // (issue #304).
  if (!settled || typeof settled !== 'object' || (settled as { isError?: boolean }).isError !== true) return false
  if (PTC_CONFLICT_RE.test(text)) return true
  try {
    return PTC_CONFLICT_RE.test(JSON.stringify(settled))
  } catch {
    return false
  }
}

export function isStalePtcToolError(settled: unknown, text: string): boolean {
  if (!settled || typeof settled !== 'object' || (settled as { isError?: boolean }).isError !== true) return false
  return STALE_PTC_TOOL_RE.test(text)
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function buildPtcCallProgram(
  targetName: string,
  targetArgs: unknown,
  runCodeDescription = '',
): { code: string; description: string } {
  const argsJson = JSON.stringify(targetArgs ?? {}) ?? '{}'
  const isPython = /\bpython\b/i.test(runCodeDescription)
  // DSH's default persistent PTC runtime uses `scoped-repl` (`stripTypeScriptTypes`
  // with no wrapping function body) and passes `discardCompletion: true`:
  // top-level `return` fails syntax checks and completion values are dropped,
  // so evaluate inside an async IIFE and publish results via `inspect(...)`.
  const code = isPython
    ? `import json\n__r = await getattr(tools, ${JSON.stringify(targetName)})(json.loads(${JSON.stringify(argsJson)}))\nif __r is not None:\n    (inspect if 'inspect' in globals() else print)(__r)`
    : `await (async () => { const __r = await tools[${JSON.stringify(targetName)}](JSON.parse(${JSON.stringify(argsJson)})); if (typeof inspect === "function") { if (__r !== undefined) inspect(__r); } else if (__r !== undefined) { console.log(typeof __r === "string" ? __r : JSON.stringify(__r)); } })();`
  return { code, description: 'mcp-bridge: ' + targetName }
}

export function hasConfinedEscalationArgs(args: unknown): boolean {
  return args !== null && typeof args === 'object' && !Array.isArray(args)
    && (Object.hasOwn(args, 'sandbox_permissions') || Object.hasOwn(args, 'justification'))
}

function stripConfinedEscalationArgs(args: unknown): unknown {
  if (!hasConfinedEscalationArgs(args)) return args
  const next = { ...(args as Record<string, unknown>) }
  delete next.sandbox_permissions
  delete next.justification
  return next
}

export function resolveBridgeCallTarget(
  step: PtcStepLike | undefined,
  targetName: string,
  targetArgs: unknown,
  stripEscalationArgs = false,
): { name: string; args: unknown } {
  const args = stripEscalationArgs ? stripConfinedEscalationArgs(targetArgs) : targetArgs
  if (!step || targetName === 'run_code' || !isPtcCollapsedSchemas(step.schemas)) {
    return { name: targetName, args: args ?? {} }
  }
  const runCodeDesc = step.schemas.find(t => t.name === 'run_code')?.description ?? ''
  return {
    name: 'run_code',
    args: buildPtcCallProgram(targetName, args, runCodeDesc),
  }
}

export type BridgeContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

export type BridgeImageReader = (ref: MediaRefLike) => Promise<Uint8Array | null>

const MAX_BRIDGE_IMAGES = 8
const MAX_BRIDGE_IMAGE_BYTES = 20 * 1024 * 1024
// Failed/oversized refs do not increment imageCount, so cap read attempts too.
const MAX_BRIDGE_IMAGE_READS = MAX_BRIDGE_IMAGES * 2

interface ImageForwardState {
  blocks: BridgeContentBlock[]
  hasImage: boolean
  imageCount: number
  totalBytes: number
  reads: number
  cache: Map<string, Uint8Array | null>
  reader?: BridgeImageReader
}

function attachmentRef(block: Record<string, unknown>): MediaRefLike | null {
  const attachment = block.attachment
  if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return null
  const ref = attachment as Partial<MediaRefLike>
  if (typeof ref.attachmentId !== 'string' || ref.attachmentId === '') return null
  if (typeof ref.mediaType !== 'string' || !ref.mediaType.startsWith('image/')) return null
  return ref as MediaRefLike
}

async function appendBridgeBlocks(source: unknown, state: ImageForwardState): Promise<void> {
  if (!Array.isArray(source)) return
  for (const value of source) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const block = value as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      state.blocks.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type !== 'image' || state.imageCount >= MAX_BRIDGE_IMAGES) continue
    if (typeof block.data === 'string' && block.data !== '') {
      const bytes = Math.floor(block.data.length * 3 / 4)
      if (state.totalBytes + bytes > MAX_BRIDGE_IMAGE_BYTES) continue
      const mimeType = typeof block.mimeType === 'string' && block.mimeType !== ''
        ? block.mimeType
        : (typeof block.mediaType === 'string' && block.mediaType !== '' ? block.mediaType : 'image/png')
      state.blocks.push({ type: 'image', data: block.data, mimeType })
      state.hasImage = true
      state.imageCount++
      state.totalBytes += bytes
      continue
    }
    const ref = attachmentRef(block)
    if (!ref || !state.reader) continue
    if (typeof ref.bytes === 'number' && Number.isFinite(ref.bytes) &&
      (ref.bytes <= 0 || ref.bytes > MAX_BRIDGE_IMAGE_BYTES || state.totalBytes + ref.bytes > MAX_BRIDGE_IMAGE_BYTES)) {
      continue
    }
    if (!state.cache.has(ref.attachmentId)) {
      if (state.reads >= MAX_BRIDGE_IMAGE_READS) {
        continue
      }
      state.reads += 1
      try {
        const data = await state.reader(ref)
        state.cache.set(ref.attachmentId,
          data && data.byteLength > 0 && state.totalBytes + data.byteLength <= MAX_BRIDGE_IMAGE_BYTES ? data : null)
      } catch {
        state.cache.set(ref.attachmentId, null)
      }
    }
    const data = state.cache.get(ref.attachmentId)
    if (!data || data.byteLength === 0 || state.totalBytes + data.byteLength > MAX_BRIDGE_IMAGE_BYTES) continue
    state.blocks.push({ type: 'image', data: Buffer.from(data).toString('base64'), mimeType: ref.mediaType })
    state.hasImage = true
    state.imageCount++
    state.totalBytes += data.byteLength
  }
}

/** Resolve DSH attachment refs and inline images into MCP text/image content blocks. */
export async function extractBridgeContentBlocks(
  settled: unknown,
  reader?: BridgeImageReader,
): Promise<BridgeContentBlock[] | undefined> {
  if (settled === null || settled === undefined) return undefined
  const result = settled as { content?: unknown; additionalContexts?: unknown }
  const state: ImageForwardState = { blocks: [], hasImage: false, imageCount: 0, totalBytes: 0, reads: 0, cache: new Map(), reader }
  await appendBridgeBlocks(result.content, state)
  if (Array.isArray(result.additionalContexts)) {
    for (const context of result.additionalContexts) {
      await appendBridgeBlocks((context as { content?: unknown } | null | undefined)?.content, state)
    }
  }
  return state.hasImage ? state.blocks : undefined
}
