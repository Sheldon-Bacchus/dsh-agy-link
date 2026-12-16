// Lifecycle sync & differential scope bookkeeping for on-disk MCP bridge registries.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BridgeReadyGate } from './bridge-ready.ts'
import {
  applySchemaDoctor,
  invalidateToolStateCaches,
  makeRegistryRestore,
  mcpServerKey,
  pruneBridgeToolStateCaches,
  sanitizeShimPath,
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
  restores: Array<() => void>
  /** ACP sessions create descriptor caches without writing registry files. */
  acpToolCacheFiles?: Set<string>
  doctorRestores?: Array<() => void>
  /** Optional host logger (schema-doctor wrap decisions are worth a line). */
  log?: (message: string) => void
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
  restore: () => void
}

const registeredFilesByBridge = new WeakMap<object, Map<string, RegisteredFileEntry>>()

function removeRestoreHook(restores: Array<() => void>, restore: () => void): void {
  const idx = restores.indexOf(restore)
  if (idx >= 0) restores.splice(idx, 1)
}

function writeMcpConfigWithStatus(
  file: string,
  bridge: McpConfigBridgeInput,
  log?: (message: string) => void,
  schemaDoctor = true,
): { ok: boolean; restore: () => void } {
  const key = mcpServerKey(bridge.port)
  let previous: string | null = null
  try {
    if (existsSync(file)) previous = readFileSync(file, 'utf8')
  } catch {
    previous = null
  }
  let root: Record<string, unknown> = {}
  if (previous !== null) {
    try {
      const v = JSON.parse(previous)
      if (v && typeof v === 'object') root = v as Record<string, unknown>
    } catch {
      root = {}
    }
  }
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
  } catch {
    return { ok: false, restore: () => {} }
  }
  return { ok: true, restore: makeRegistryRestore({ file, key, previous, writtenBytes }) }
}

export function writeMcpConfig(
  file: string,
  bridge: McpConfigBridgeInput,
  log?: (message: string) => void,
  schemaDoctor = true,
): () => void {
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
  let files = registeredFilesByBridge.get(bridge)
  if (files === undefined) {
    files = new Map<string, RegisteredFileEntry>()
    registeredFilesByBridge.set(bridge, files)
  }
  const existing = files.get(file)
  if (existing?.schemaDoctor === schemaDoctor) return
  if (existing !== undefined) {
    existing.restore()
    files.delete(file)
    removeRestoreHook(state.restores, existing.restore)
  }
  const written = writeMcpConfigWithStatus(file, bridge, state.log, schemaDoctor)
  if (!written.ok) return
  files.set(file, { schemaDoctor, restore: written.restore })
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
  const desired = new Set(targets)
  const files = registeredFilesByBridge.get(bridge)
  let removed = false
  if (files !== undefined) {
    for (const [file, entry] of [...files.entries()]) {
      if (desired.has(file)) continue
      entry.restore()
      files.delete(file)
      removeRestoreHook(state.restores, entry.restore)
      pruneBridgeToolStateCaches([file], bridge.port, state.log)
      removed = true
    }
  }
  for (const file of desired) {
    registerBridgeMcpConfig(state, file, schemaDoctor)
  }
  if (removed) bridge.noteToolsChanged()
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
  if (state.doctorRestores) {
    for (const undo of state.doctorRestores) undo()
    state.doctorRestores = []
  }
  for (const undo of state.restores) undo()
  const bridge = state.bridge
  const acpToolCacheFiles = state.acpToolCacheFiles
  delete state.acpToolCacheFiles
  state.bridge = null
  state.ready?.settle()
  state.ready = null
  state.restores = []
  if (bridge !== null) {
    const registeredFiles = registeredFilesByBridge.get(bridge)
    registeredFilesByBridge.delete(bridge)
    await bridge.close()
    pruneBridgeToolStateCaches([...(registeredFiles?.keys() ?? []), ...(acpToolCacheFiles ?? [])], bridge.port, state.log)
  }
}
