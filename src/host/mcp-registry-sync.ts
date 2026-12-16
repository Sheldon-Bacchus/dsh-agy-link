// Lifecycle sync & differential scope bookkeeping for on-disk MCP bridge registries.
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { BridgeReadyGate } from './bridge-ready.ts'
import {
  applySchemaDoctor,
  hasRegistryEntryForPort,
  invalidateToolStateCaches,
  isEnoentError,
  makeRegistryRestore,
  mcpServerKey,
  pruneBridgeToolStateCaches,
  sanitizeShimPath,
  unwrapIfOrphaned,
  writePrivateMcpFile,
} from './mcp-registry.ts'
import { pruneBridgeEntries, pruneDeadBridgeEntries } from './mcp-registry-prune.ts'
import { unwrapForeignServers } from './mcp-sanitize.ts'

export interface BridgeEndpointLike {
  bridgeScript: string
  token: string
  url: string
  port: number
  noteToolsChanged(route?: string): void
  close(): Promise<void>
}

export interface BridgeRegistryState<B extends BridgeEndpointLike = BridgeEndpointLike> {
  bridge: B | null
  /** In-flight startup readiness gate (leak-free Set of waiters). */
  ready?: BridgeReadyGate | null
  restores: Array<() => boolean>
  /** Failed restores carried across bridge generations so a later sync retries them. */
  pendingRestores?: PendingRegistryRestore[]
  /** ACP sessions create descriptor caches without writing registry files. */
  acpToolCacheFiles?: Set<string>
  doctorRestores?: Array<() => boolean>
  /** Optional host logger (schema-doctor wrap decisions are worth a line). */
  log?: (message: string) => void
}

export interface PendingRegistryRestore {
  file: string
  port: number
  restore: () => boolean
}

export type McpConfigBridgeInput = Pick<BridgeEndpointLike, 'bridgeScript' | 'url' | 'token' | 'port'> & {
  close?: () => Promise<void>
  noteToolsChanged?: (route?: string) => void
  toolsEpoch?: () => number
  bindProcessRoute?: (processRoute: string, stepRoute: string) => () => void
}

/**
 * The `mcpServers` entry that points Antigravity at our stdio bridge.
 *
 * On the DSH desktop build `execPath` is the ELECTRON binary, so launching the
 * bridge that way started a second Electron instance whose window stole focus
 * every time a tool call spawned the server (issue #140). `ELECTRON_RUN_AS_NODE`
 * makes that same binary behave as a plain Node process; a real `node` binary
 * ignores it, so it is only added when the host actually is Electron.
 */
export function mcpServerEntry(
  bridge: Pick<BridgeEndpointLike, 'bridgeScript' | 'url' | 'token' | 'port'>,
  execPath: string,
  isElectron: boolean,
): { type: 'stdio'; command: string; args: string[]; env: Record<string, string> } {
  return {
    type: 'stdio',
    command: execPath,
    args: [bridge.bridgeScript],
    env: {
      DSH_MCP_URL: bridge.url,
      DSH_MCP_TOKEN: bridge.token,
      DSH_MCP_PID: String(process.pid),
      DSH_MCP_SERVER_KEY: mcpServerKey(bridge.port),
      ...(isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  }
}

interface RegisteredFileEntry {
  schemaDoctor: boolean
  restore: () => boolean
}

const registeredFilesByBridge = new WeakMap<object, Map<string, RegisteredFileEntry>>()
/** All registry paths touched on a `BridgeRegistryState`, preserved across scope-outs until teardown. */
const knownRegistryFilesByState = new WeakMap<object, Set<string>>()
const knownRegistryEpochByState = new WeakMap<object, number>()

function noteKnownRegistryFile(state: object, file: string): void {
  if (file === '') return
  let known = knownRegistryFilesByState.get(state)
  if (known === undefined) {
    known = new Set<string>()
    knownRegistryFilesByState.set(state, known)
  }
  known.add(file)
  knownRegistryEpochByState.set(state, (knownRegistryEpochByState.get(state) ?? 0) + 1)
}

const cacheRootOf = (file: string): string => resolve(dirname(file), '..', 'antigravity-cli', 'mcp')

/** Prune `port` descriptor caches only for cache roots with no failed or foreign-owned registry file. */
function pruneUncoveredCaches<B extends BridgeEndpointLike>(
  state: BridgeRegistryState<B>,
  candidates: Iterable<string>,
  port: number,
  extraCheckFiles: Iterable<string> = [],
  failedFiles: ReadonlySet<string> = new Set(),
): void {
  const candidateList = [...new Set(candidates)].filter((f) => f !== '')
  if (candidateList.length === 0) return
  const checkFiles = new Set<string>(candidateList)
  for (const f of extraCheckFiles) if (f !== '') checkFiles.add(f)
  const known = knownRegistryFilesByState.get(state)
  if (known) for (const f of known) if (f !== '') checkFiles.add(f)
  const registered = state.bridge ? registeredFilesByBridge.get(state.bridge) : undefined
  if (registered) for (const f of registered.keys()) if (f !== '') checkFiles.add(f)
  for (const rec of state.pendingRestores ?? []) if (rec.file !== '') checkFiles.add(rec.file)
  for (const f of state.acpToolCacheFiles ?? []) if (f !== '') checkFiles.add(f)

  const protectedRoots = new Set<string>()
  for (const f of checkFiles) {
    if (failedFiles.has(f) || hasRegistryEntryForPort(f, port)) protectedRoots.add(cacheRootOf(f))
  }
  const prunable = candidateList.filter(
    (f) => !failedFiles.has(f) && !hasRegistryEntryForPort(f, port) && !protectedRoots.has(cacheRootOf(f)),
  )
  if (prunable.length > 0) pruneBridgeToolStateCaches(prunable, port, state.log)
}

function removeRestoreHook(restores: Array<() => boolean>, restore: () => boolean): void {
  const idx = restores.indexOf(restore)
  if (idx >= 0) restores.splice(idx, 1)
}

const noopRestore = (): boolean => true

/** Strip superseded same-key / dead-bridge entries from a rollback snapshot so tearing down never resurrects stale credentials. */
function sanitizeRollbackSnapshot(previous: string | null, key: string): string | null {
  if (previous === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(previous)
  } catch {
    return previous
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return previous
  const doc = parsed as Record<string, unknown>
  const rawServers = doc.mcpServers
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) return previous
  const servers = { ...(rawServers as Record<string, unknown>) }
  const hadKey = key in servers
  if (hadKey) delete servers[key]
  const pruned = pruneBridgeEntries(servers)
  if (!hadKey && pruned === 0) return previous
  unwrapIfOrphaned(servers)
  if (Object.keys(servers).length === 0 && Object.keys(doc).every((k) => k === 'mcpServers')) {
    return null
  }
  return JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n'
}

function writeMcpConfigWithStatus(
  file: string,
  bridge: McpConfigBridgeInput,
  log?: (message: string) => void,
  schemaDoctor = true,
): { ok: boolean; restore: () => boolean } {
  const key = mcpServerKey(bridge.port)
  let previous: string | null = null
  try {
    previous = readFileSync(file, 'utf8')
  } catch (err) {
    if (!isEnoentError(err)) {
      log?.('[mcp] refusing to rewrite ' + file + ': cannot read existing config: ' + String(err))
      return { ok: false, restore: noopRestore }
    }
  }
  let root: Record<string, unknown> = {}
  if (previous !== null) {
    let v: unknown
    try {
      v = JSON.parse(previous)
    } catch (err) {
      log?.('[mcp] refusing to overwrite ' + file + ': existing file is not valid JSON: ' + String(err))
      return { ok: false, restore: noopRestore }
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      log?.('[mcp] refusing to overwrite ' + file + ': existing config root is not a JSON object')
      return { ok: false, restore: noopRestore }
    }
    root = v as Record<string, unknown>
    if (root.mcpServers !== undefined
      && (!root.mcpServers || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers))) {
      log?.('[mcp] refusing to overwrite ' + file + ': existing mcpServers is not a JSON object')
      return { ok: false, restore: noopRestore }
    }
  }
  const rollbackPrevious = sanitizeRollbackSnapshot(previous, key)
  const servers = (root.mcpServers && typeof root.mcpServers === 'object' ? root.mcpServers : {}) as Record<string, unknown>
  pruneBridgeEntries(servers, key)
  servers[key] = mcpServerEntry(bridge, process.execPath, process.versions.electron !== undefined)
  const wrappedNames = schemaDoctor
    ? applySchemaDoctor(servers, {
        shimScript: sanitizeShimPath(bridge.bridgeScript),
        nodeBin: process.execPath,
        isElectron: process.versions.electron !== undefined,
        ...(log === undefined ? {} : { log }),
      })
    : (unwrapForeignServers(servers), [])
  root.mcpServers = servers
  let writtenBytes = ''
  try {
    mkdirSync(dirname(file), { recursive: true })
    writtenBytes = JSON.stringify(root, null, 2) + '\n'
    writePrivateMcpFile(file, writtenBytes)
    const cleared = invalidateToolStateCaches(file, wrappedNames)
    if (cleared.length > 0) {
      log?.('[mcp] dropped stale agy tool state for: ' + cleared.join(','))
    }
  } catch (err) {
    log?.('[mcp] could not write ' + file + ': ' + String(err))
    return { ok: false, restore: noopRestore }
  }
  return { ok: true, restore: makeRegistryRestore({ file, key, previous: rollbackPrevious, writtenBytes }) }
}

export function writeMcpConfig(
  file: string,
  bridge: McpConfigBridgeInput,
  log?: (message: string) => void,
  schemaDoctor = true,
): () => boolean {
  return writeMcpConfigWithStatus(file, bridge, log, schemaDoctor).restore
}

/**
 * Idempotently register the MCP bridge into `file` and record its restore
 * hook on `state.restores` only after the disk write succeeds.
 */
export function registerBridgeMcpConfig<B extends BridgeEndpointLike>(
  state: BridgeRegistryState<B>,
  file: string,
  schemaDoctor = true,
): void {
  const bridge = state.bridge
  if (bridge === null) return
  const retried = retryPendingRestores(state, file)
  if (retried.blockedFiles.has(file)) return
  let files = registeredFilesByBridge.get(bridge)
  if (files === undefined) {
    files = new Map<string, RegisteredFileEntry>()
    registeredFilesByBridge.set(bridge, files)
  }
  const existing = files.get(file)
  if (existing?.schemaDoctor === schemaDoctor) return
  if (existing !== undefined) {
    // Only forget the old registration after its undo actually succeeded. A
    // failed restore (EBUSY/EACCES) keeps the entry + hook so a later sync retries.
    if (existing.restore() === false) return
    files.delete(file)
    removeRestoreHook(state.restores, existing.restore)
  }
  const written = writeMcpConfigWithStatus(file, bridge, state.log, schemaDoctor)
  if (!written.ok) return
  files.set(file, { schemaDoctor, restore: written.restore })
  noteKnownRegistryFile(state, file)
  state.restores.push(written.restore)
  bridge.noteToolsChanged()
}

/**
 * Synchronize on-disk MCP registry files to match `targets`, differentially
 * undoing any files that left the active `mcpConfigScope` and registering new ones.
 */
export function syncBridgeRegistryTargets<B extends BridgeEndpointLike>(
  state: BridgeRegistryState<B>,
  targets: readonly string[],
  schemaDoctor = true,
): void {
  const bridge = state.bridge
  if (bridge === null) return
  const retried = retryPendingRestores(state)
  const desired = new Set(targets)
  const files = registeredFilesByBridge.get(bridge)
  let removed = false
  if (files !== undefined) {
    const removedFiles: string[] = []
    const failedFiles = new Set<string>()
    for (const [file, entry] of [...files.entries()]) {
      if (desired.has(file)) continue
      // Keep the registration and its descriptor cache when the undo failed:
      // the DSH_MCP_TOKEN entry is still on disk and needs a later retry.
      if (entry.restore() === false) {
        failedFiles.add(file)
        continue
      }
      files.delete(file)
      removeRestoreHook(state.restores, entry.restore)
      removedFiles.push(file)
      removed = true
    }
    pruneUncoveredCaches(state, removedFiles, bridge.port, failedFiles, failedFiles)
  }
  for (const file of desired) {
    if (retried.blockedFiles.has(file)) continue
    registerBridgeMcpConfig(state, file, schemaDoctor)
  }
  if (removed || retried.changed) bridge.noteToolsChanged()
}

/**
 * Retry registry restores that failed during an earlier teardown. A successful
 * retry drops the descriptor caches of the port that wrote the entry, even when
 * the bridge that owned it is long gone. Blocked files stay pending so callers
 * can avoid overwriting a registry that still carries our stale entry.
 */
export function retryPendingRestores<B extends BridgeEndpointLike>(
  state: BridgeRegistryState<B>,
  onlyFile?: string,
): { changed: boolean; blockedFiles: Set<string> } {
  const pending = state.pendingRestores
  if (pending === undefined || pending.length === 0) return { changed: false, blockedFiles: new Set<string>() }
  let changed = false
  const blockedFiles = new Set<string>()
  const remaining: PendingRegistryRestore[] = []
  const succeededByPort = new Map<number, string[]>()
  for (const rec of pending) {
    if (onlyFile !== undefined && rec.file !== onlyFile) {
      remaining.push(rec)
      continue
    }
    if (rec.restore() === false) {
      remaining.push(rec)
      if (rec.file !== '') blockedFiles.add(rec.file)
      continue
    }
    while (state.restores.includes(rec.restore)) removeRestoreHook(state.restores, rec.restore)
    if (rec.file === '' || !hasRegistryEntryForPort(rec.file, rec.port)) {
      changed = true
      if (rec.file !== '') {
        const list = succeededByPort.get(rec.port) ?? []
        list.push(rec.file)
        succeededByPort.set(rec.port, list)
      }
    }
  }
  state.pendingRestores = remaining
  for (const [port, files] of succeededByPort) {
    const failedForPort = new Set(remaining.filter((r) => r.port === port && r.file !== '').map((r) => r.file))
    pruneUncoveredCaches(state, files, port, [], failedForPort)
  }
  return { changed, blockedFiles }
}

/** Prune dead bridge entries across `targets` without throwing on unreadable files. */
export function pruneBridgeRegistryTargets(targets: readonly string[], log: (message: string) => void): void {
  for (const file of targets) {
    try {
      pruneDeadBridgeEntries(file, log)
    } catch (err) {
      log('mcp: could not prune ' + file + ': ' + String(err))
    }
  }
}

/** Restore every registered MCP config file and close the active bridge. */
export async function teardownBridgeState<B extends BridgeEndpointLike>(state: BridgeRegistryState<B>): Promise<void> {
  const pendingDoctor: Array<() => boolean> = []
  if (state.doctorRestores) {
    for (const undo of state.doctorRestores) {
      if (undo() === false) pendingDoctor.push(undo)
    }
  }
  state.doctorRestores = pendingDoctor
  const bridge = state.bridge
  const registeredFiles = bridge === null ? undefined : registeredFilesByBridge.get(bridge)
  const priorPending = state.pendingRestores ?? []
  // File/port metadata for every restore hook, so failed ones can be retried
  // by a later bridge generation that no longer knows about this bridge.
  const meta = new Map<() => boolean, { file: string; port: number }>()
  if (bridge !== null && registeredFiles !== undefined) {
    for (const [file, entry] of registeredFiles) meta.set(entry.restore, { file, port: bridge.port })
  }
  for (const rec of priorPending) {
    if (!meta.has(rec.restore)) meta.set(rec.restore, { file: rec.file, port: rec.port })
  }
  if (bridge !== null) registeredFilesByBridge.delete(bridge)
  // Deduplicate callbacks so a hook queued in both lists runs at most once.
  const hooks: Array<() => boolean> = []
  const seen = new Set<() => boolean>()
  for (const undo of state.restores) {
    if (seen.has(undo)) continue
    seen.add(undo)
    hooks.push(undo)
  }
  for (const rec of priorPending) {
    if (seen.has(rec.restore)) continue
    seen.add(rec.restore)
    hooks.push(rec.restore)
  }
  const failedRestores = new Set<() => boolean>()
  for (const undo of hooks) {
    if (undo() === false) failedRestores.add(undo)
  }
  const acpToolCacheFiles = state.acpToolCacheFiles
  delete state.acpToolCacheFiles
  state.bridge = null
  state.ready?.settle()
  state.ready = null
  // Failed hooks stay queued so a later teardown/sync retries removing the
  // on-disk entry that still carries DSH_MCP_TOKEN.
  state.restores = [...failedRestores]
  const pendingNext: PendingRegistryRestore[] = []
  for (const undo of failedRestores) {
    const m = meta.get(undo)
    if (m !== undefined) pendingNext.push({ file: m.file, port: m.port, restore: undo })
  }
  state.pendingRestores = pendingNext
  const knownSnapshot = [...(knownRegistryFilesByState.get(state) ?? [])]
  const knownEpoch = knownRegistryEpochByState.get(state) ?? 0
  const extraKnown = [...(registeredFiles?.keys() ?? []), ...knownSnapshot, ...priorPending.map((r) => r.file), ...(acpToolCacheFiles ?? [])]
  const failedForPort = (port: number): Set<string> => {
    const out = new Set<string>()
    if (bridge !== null && bridge.port === port && registeredFiles) {
      for (const [file, entry] of registeredFiles) if (failedRestores.has(entry.restore)) out.add(file)
    }
    for (const rec of priorPending) {
      if (rec.port === port && rec.file !== '' && failedRestores.has(rec.restore)) out.add(rec.file)
    }
    return out
  }
  if (bridge !== null) {
    await bridge.close()
    pruneUncoveredCaches(state, [...(registeredFiles?.keys() ?? []), ...(acpToolCacheFiles ?? [])], bridge.port, extraKnown, failedForPort(bridge.port))
  }
  // Prior-generation entries are removed from their own registries, so their
  // descriptor caches must be pruned under the OLD port, not this bridge's.
  const priorByPort = new Map<number, string[]>()
  for (const rec of priorPending) {
    if (failedRestores.has(rec.restore) || rec.file === '') continue
    const list = priorByPort.get(rec.port) ?? []
    list.push(rec.file)
    priorByPort.set(rec.port, list)
  }
  for (const [port, files] of priorByPort) {
    pruneUncoveredCaches(state, files, port, extraKnown, failedForPort(port))
  }
  if (state.pendingRestores.length === 0 && state.bridge === null && (knownRegistryEpochByState.get(state) ?? 0) === knownEpoch) {
    knownRegistryFilesByState.delete(state)
  }
}
