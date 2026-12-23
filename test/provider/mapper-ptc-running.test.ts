import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { EventMapper } from '../../src/host/mapper.ts'
import { mirrorCallId } from '../../src/host/recording.ts'
import { parseMirrorInvocation } from '../../src/host/mirror-tool.ts'

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>
type ToolCallEnd = Extract<StreamChunk, { type: 'block-end' }> & {
  block: { type: 'tool-call'; id: string; name: string; arguments: string }
}

function newSpan(runId: string, useCodeWrapper: boolean): EventMapper {
  return new EventMapper({ runId, cutOnTool: true, useCodeWrapper })
}

function mapAll(mapper: EventMapper, events: unknown[], startIdx = 0): StreamChunk[] {
  const out: StreamChunk[] = []
  let i = startIdx
  for (const ev of events) {
    out.push(...mapper.map(ev as never, i))
    i++
    if (mapper.isFinished) break
  }
  return out
}

function lastChunk(cs: StreamChunk[]): StreamChunk {
  const c = cs[cs.length - 1]
  assert.ok(c !== undefined)
  return c
}

function asFinish(c: StreamChunk): FinishChunk {
  assert.equal(c.type, 'finish')
  return c as FinishChunk
}

function toolCallEnds(cs: StreamChunk[]): ToolCallEnd[] {
  return cs.filter(
    (x) => x.type === 'block-end' && (x as { block: { type: string } }).block.type === 'tool-call',
  ) as unknown as ToolCallEnd[]
}

test('PTC RUNNING step produces no tool-call; same stepKey DONE emits a full run_code card', () => {
  const m = newSpan('run-ptc', true)
  const runningEv = {
    kind: 'step',
    stepKey: '7',
    stepKind: 'tool',
    state: 'RUNNING',
    text: '',
    tool: { name: 'run_command', args: { command: 'npm test' } },
  }
  // RUNNING in Code Mode must not cut: the original /call is still in flight.
  const runningChunks = mapAll(m, [runningEv], 0)
  assert.deepEqual(runningChunks, [])
  assert.equal(toolCallEnds(runningChunks).length, 0)
  assert.equal(m.isFinished, false)
  // The mapper returned before the native running-fallback output rewrite.
  assert.equal((runningEv.tool as { output?: unknown }).output, undefined)

  // The terminal update for the SAME stepKey must still cut a mirror card.
  const doneChunks = mapAll(m, [
    {
      kind: 'step',
      stepKey: '7',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: { name: 'run_command', args: { command: 'npm test' }, output: 'all 12 tests passed' },
    },
  ], 1)
  const ends = toolCallEnds(doneChunks)
  assert.equal(ends.length, 1)
  const end = ends[0]!
  assert.equal(end.block.name, 'run_code')
  assert.equal(end.block.id, mirrorCallId('run-ptc', 1))
  const args = JSON.parse(end.block.arguments) as { code: string; description: string }
  const inv = parseMirrorInvocation(args.code)
  assert.ok(inv !== null, 'code embeds the agy_tool invocation')
  assert.equal(inv.run, 'run-ptc')
  assert.equal(inv.step, 1)
  // Real tool args reach the card title; the DONE payload keeps its result.
  assert.ok(args.description.includes('npm test'), args.description)
  assert.ok(args.description.includes('run_command'), args.description)
  assert.equal(asFinish(lastChunk(doneChunks)).reason.kind, 'tool-calls')
  assert.equal(m.isFinished, true)
})

test('native mode (useCodeWrapper: false) still cuts RUNNING immediately as agy_tool', () => {
  const m = newSpan('run-native', false)
  const chunks = mapAll(m, [
    {
      kind: 'step',
      stepKey: '3',
      stepKind: 'tool',
      state: 'RUNNING',
      text: 'Tool is running as a background task with task id: task-1',
      tool: { name: 'run_command', args: { command: 'ls' } },
    },
  ])
  const ends = toolCallEnds(chunks)
  assert.equal(ends.length, 1)
  const end = ends[0]!
  assert.equal(end.block.name, 'agy_tool')
  const args = JSON.parse(end.block.arguments) as {
    run: string
    step: number
    tool: string
    input: Record<string, unknown>
  }
  assert.equal(args.run, 'run-native')
  assert.equal(args.step, 0)
  assert.equal(args.tool, 'run_command')
  assert.deepEqual(args.input, { command: 'ls' })
  assert.equal(asFinish(lastChunk(chunks)).reason.kind, 'tool-calls')
  assert.equal(m.isFinished, true)
})

test('PTC cuts ERROR / CANCELED / CANCELLED terminal steps as run_code cards', () => {
  for (const state of ['ERROR', 'CANCELED', 'CANCELLED'] as const) {
    const m = newSpan('run-ptc-term', true)
    const chunks = mapAll(m, [
      {
        kind: 'step',
        stepKey: '4',
        stepKind: 'tool',
        state,
        text: '',
        tool: { name: 'find_by_name', args: { pattern: 'x' } },
      },
    ])
    const ends = toolCallEnds(chunks)
    assert.equal(ends.length, 1, state)
    const end = ends[0]!
    assert.equal(end.block.name, 'run_code', state)
    const args = JSON.parse(end.block.arguments) as { code: string; description: string }
    const inv = parseMirrorInvocation(args.code)
    assert.ok(inv !== null, state)
    assert.equal(inv.run, 'run-ptc-term', state)
    assert.equal(inv.step, 0, state)
    assert.ok(args.description.includes('find_by_name'), args.description)
    assert.equal(asFinish(lastChunk(chunks)).reason.kind, 'tool-calls', state)
    assert.equal(m.isFinished, true, state)
  }
})
