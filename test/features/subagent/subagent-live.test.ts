import test from 'node:test'
import assert from 'node:assert/strict'

import {
  attachSubagentTracker,
  dedupeSubagentItems,
  detachSubagentTracker,
  snapshotSessionSubagents,
  snapshotSubagents,
  type SubagentSnapshotItem,
  type SubagentTrackable,
} from '../../../src/features/subagent/live.ts'
import { SubagentTracker } from '../../../src/features/subagent/tracker.ts'

function fake(running: number, total: number): SubagentTrackable {
  return {
    snapshot: () => ({
      total,
      running,
      items: Array.from({ length: total }, (_, i) => ({
        conversationId: `c${i}`,
        role: `R${i}`,
        typeName: 'builder',
        running: i < running,
        lastAction: i < running ? '正在执行终端命令: build' : '已停止 (DONE)',
        startedAt: 1,
        lastAt: 2,
      })),
    }),
  }
}

/** One tracked subagent, hand-built so `running`/`lastAt` can be varied. */
function item(conversationId: string, running: boolean, lastAt: number): SubagentSnapshotItem {
  return { conversationId, role: 'builder', typeName: 'builder', running, lastAction: 'build', startedAt: 1, lastAt }
}

test('live registry scopes subagents per session and aggregates them', () => {
  const a = fake(2, 3)
  const b = fake(1, 1)
  attachSubagentTracker('sess-1', a)
  attachSubagentTracker('sess-2', b)

  const snap = snapshotSubagents()
  const s1 = snap.find((s) => s.session === 'sess-1')
  const s2 = snap.find((s) => s.session === 'sess-2')
  assert.equal(s1?.total, 3)
  assert.equal(s1?.running, 2)
  assert.equal(s2?.total, 1)
  assert.equal(s2?.running, 1)

  detachSubagentTracker('sess-1', a)
  const after = snapshotSubagents()
  assert.equal(after.find((s) => s.session === 'sess-1'), undefined, 'an emptied session disappears')
  assert.ok(after.find((s) => s.session === 'sess-2'))
})

test('an empty session key or a tracker with no items is never reported', () => {
  const idle = fake(0, 0)
  attachSubagentTracker('', idle)
  attachSubagentTracker('sess-idle', idle)
  const snap = snapshotSubagents()
  assert.equal(snap.some((s) => s.session === ''), false, 'blank session key is ignored')
  assert.equal(snap.some((s) => s.session === 'sess-idle'), false, 'a tracker with zero items is skipped')
})

test('SubagentTracker.snapshot() is empty before any subagent is discovered', () => {
  const tracker = new SubagentTracker({ onEvent: () => {} })
  const snap = tracker.snapshot()
  assert.deepEqual(snap, { total: 0, running: 0, items: [] })
})

// issue #258: the ACP path mounted TWO trackers on one session key, so every
// running subagent appeared twice in /status.subagents (3 -> 6).
test('dedupeSubagentItems collapses one agy conversation to a single item', () => {
  assert.deepEqual(dedupeSubagentItems([]), [])

  const finished = item('c1', false, 10)
  const staleLive = item('c1', true, 5)
  // Activity outranks the claimed state: a stale tracker's running:true must not
  // hide the newer tracker that already saw the subagent stop.
  assert.deepEqual(dedupeSubagentItems([finished, staleLive]), [finished], 'the newer stop report wins over a stale running one')
  assert.deepEqual(dedupeSubagentItems([staleLive, finished]), [finished], 'order must not matter')
  assert.deepEqual(
    dedupeSubagentItems([item('c2', true, 7), item('c2', false, 7)]),
    [item('c2', true, 7)],
    'only equal timestamps fall back to preferring the running report',
  )

  const newer = item('c1', false, 20)
  assert.deepEqual(dedupeSubagentItems([finished, newer]), [newer], 'the most recently active wins')
  assert.deepEqual(
    dedupeSubagentItems([staleLive, item('c2', false, 9), item('c2', false, 8)]),
    [staleLive, item('c2', false, 9)],
    'distinct conversations are all kept',
  )

  // A blank conversation id cannot be proven identical, so nothing is merged.
  assert.equal(dedupeSubagentItems([item('', false, 1), item('', false, 2)]).length, 2)
})

test('two trackers on one session key report the doubled subagent once', () => {
  const tracker: SubagentTrackable = {
    snapshot: () => ({ total: 2, running: 1, items: [item('conv-a', true, 5), item('conv-b', false, 4)] }),
  }
  const second: SubagentTrackable = {
    snapshot: () => ({ total: 2, running: 1, items: [item('conv-a', true, 6), item('conv-b', false, 3)] }),
  }
  attachSubagentTracker('sess-dup', tracker)
  attachSubagentTracker('sess-dup', second)
  try {
    const items = snapshotSessionSubagents('sess-dup')
    assert.equal(items.length, 2, 'the same two conversations must not appear four times')
    assert.equal(items.find((i) => i.conversationId === 'conv-a')?.lastAt, 6, 'the freshest report wins')

    const session = snapshotSubagents().find((s) => s.session === 'sess-dup')
    assert.equal(session?.total, 2)
    assert.equal(session?.running, 1, 'counts are recomputed from the deduped items')
  } finally {
    detachSubagentTracker('sess-dup', tracker)
    detachSubagentTracker('sess-dup', second)
  }
})
