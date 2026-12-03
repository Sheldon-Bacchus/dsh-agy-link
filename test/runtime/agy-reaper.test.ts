import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startAgyProcess } from '../../src/runtime/agy/process.ts'
import {
  ensureAgyReaper,
  markRequestDone,
  stopAgyReaper,
  sweepTrackedAgyProcesses,
  touchAgyProcess,
  trackAgyProcess,
  trackedAgyProcesses,
  untrackAgyProcess,
} from '../../src/runtime/agy/reaper.ts'

test('agyReaper tracks, touches, marks requestDone and sweeps idle/completed children', () => {
  trackedAgyProcesses.clear()
  const killed: number[] = []
  try {
    trackAgyProcess({ pid: 90001, idleKillMs: 20_000, now: 1_000, startReaper: false, kill: () => killed.push(90001) })
    trackAgyProcess({ pid: 90002, idleKillMs: 20_000, now: 1_000, startReaper: false, kill: () => killed.push(90002) })
    trackAgyProcess({ pid: 90003, idleKillMs: 0, now: 1_000, startReaper: false, kill: () => killed.push(90003) })

    touchAgyProcess(90002, 15_000)
    assert.equal(sweepTrackedAgyProcesses(22_000, { alive: () => true }), 1)
    assert.deepEqual(killed, [90001])

    markRequestDone(90002, 22_000)
    assert.equal(sweepTrackedAgyProcesses(26_000, { alive: () => true }), 0)
    assert.equal(sweepTrackedAgyProcesses(27_001, { alive: () => true }), 1)
    assert.deepEqual(killed, [90001, 90002])

    assert.equal(sweepTrackedAgyProcesses(100_000, { alive: () => true }), 0)
    assert.equal(trackedAgyProcesses.has(90003), true)
    assert.equal(sweepTrackedAgyProcesses(100_000, { alive: () => false }), 0)
    assert.equal(trackedAgyProcesses.has(90003), false)

    ensureAgyReaper(60_000)
  } finally {
    stopAgyReaper()
    untrackAgyProcess(90001)
    untrackAgyProcess(90002)
    untrackAgyProcess(90003)
    trackedAgyProcesses.clear()
  }
})

test('startAgyProcess with reaper=true untracks child when process exits normally', async () => {
  trackedAgyProcesses.clear()
  try {
    const proc = startAgyProcess({
      bin: process.execPath,
      args: ['-e', 'process.stdout.write("hi\\n")'],
      timeoutMs: 10_000,
      preemptAutoUpdate: false,
      reaper: true,
      idleKillMs: 60_000,
    })
    assert.equal(trackedAgyProcesses.has(proc.child.pid!), true)
    const out = await proc.outcome
    assert.equal(out.code, 0)
    assert.equal(trackedAgyProcesses.has(proc.child.pid!), false)
  } finally {
    stopAgyReaper()
    trackedAgyProcesses.clear()
  }
})
