// Live subagent registry.
//
// `SubagentTracker` instances are created per attempt inside the provider/ACP
// layers and were previously invisible to anything outside that attempt: the
// only trace of a running agy-internal subagent was a scrolling reasoning line.
// The header badge needs an aggregate view ("how many are running, and what is
// each one doing"), so each tracker registers itself here for the life of its
// run and the status route reads a snapshot.
//
// Keyed by DSH session id so a session's header only reports its OWN subagents.
/**
 * How long a tracked subagent may go without observed activity before the panel
 * stops calling it "running". agy never flips a finished descriptor off
 * SUBAGENT_STATE_ALIVE, so descriptor state cannot prove life; recent transcript
 * activity can, and the round ending (tracker.stop) settles the rest.
 */
export const SUBAGENT_LIVE_WINDOW_MS = 10 * 60_000

export interface SubagentSnapshotItem {
  conversationId: string
  role: string
  typeName: string
  state?: string
  running: boolean
  lastAction: string
  startedAt: number
  lastAt: number
}

export interface SubagentSnapshot {
  total: number
  running: number
  items: SubagentSnapshotItem[]
}

export interface SessionSubagentSnapshot extends SubagentSnapshot {
  session: string
}

export interface SubagentTrackable {
  snapshot(): SubagentSnapshot
}

const live = new Map<string, SubagentTrackable[]>()

export function attachSubagentTracker(sessionKey: string, tracker: SubagentTrackable): void {
  if (sessionKey === '') return
  const list = live.get(sessionKey) ?? []
  if (!list.includes(tracker)) list.push(tracker)
  live.set(sessionKey, list)
}

export function detachSubagentTracker(sessionKey: string, tracker: SubagentTrackable): void {
  if (sessionKey === '') return
  const list = live.get(sessionKey)
  if (list === undefined) return
  const next = list.filter((t) => t !== tracker)
  if (next.length === 0) live.delete(sessionKey)
  else live.set(sessionKey, next)
}

/**
 * Activity wins over the claimed state: a tracker that has not seen an event
 * since the other one did is stale, so its cached `running: true` must not mask
 * the newer tracker that already observed the stop (issue #258). Only two
 * reports with the SAME timestamp fall back to preferring the running one.
 */
function preferSubagentItem(next: SubagentSnapshotItem, prev: SubagentSnapshotItem): boolean {
  if (next.lastAt !== prev.lastAt) return next.lastAt > prev.lastAt
  return next.running && !prev.running
}

/**
 * One item per agy conversation id.
 *
 * Two trackers can report the SAME subagent (the ACP round tracker plus a
 * resumed/orchestration tracker on the same session key), which doubled every
 * header badge count (`3 → 6`, issue #258). Items without a conversation id are
 * kept as-is: they cannot be proven identical.
 */
export function dedupeSubagentItems(items: readonly SubagentSnapshotItem[]): SubagentSnapshotItem[] {
  const byConversation = new Map<string, SubagentSnapshotItem>()
  const anonymous: SubagentSnapshotItem[] = []
  for (const item of items) {
    if (item.conversationId === '') {
      anonymous.push(item)
      continue
    }
    const prev = byConversation.get(item.conversationId)
    if (prev === undefined || preferSubagentItem(item, prev)) byConversation.set(item.conversationId, item)
  }
  return [...byConversation.values(), ...anonymous]
}

/** One session's tracked subagents (the Orchestration panel merges these). */
export function snapshotSessionSubagents(session: string): SubagentSnapshotItem[] {
  const trackers = live.get(session)
  if (trackers === undefined) return []
  const items: SubagentSnapshotItem[] = []
  for (const tr of trackers) items.push(...tr.snapshot().items)
  return dedupeSubagentItems(items)
}

/** Every session that currently has at least one tracked subagent. */
export function snapshotSubagents(): SessionSubagentSnapshot[] {
  const out: SessionSubagentSnapshot[] = []
  for (const [session, trackers] of live) {
    const items = dedupeSubagentItems(trackers.flatMap((tr) => tr.snapshot().items))
    if (items.length === 0) continue
    out.push({
      session,
      total: items.length,
      running: items.filter((i) => i.running).length,
      items,
    })
  }
  return out
}
