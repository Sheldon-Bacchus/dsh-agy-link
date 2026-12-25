import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { EventMapper } from '../../src/host/mapper.ts'

type BlockEndChunk = Extract<StreamChunk, { type: 'block-end' }>
type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

function mapAll(mapper: EventMapper, events: unknown[]): StreamChunk[] {
  const out: StreamChunk[] = []
  let i = 0
  for (const ev of events) {
    out.push(...mapper.map(ev as never, i))
    i++
    if (mapper.isFinished) break
  }
  return out
}

function reasoningBlocks(cs: StreamChunk[]): string[] {
  return cs
    .filter((c): c is BlockEndChunk => c.type === 'block-end' && c.block.type === 'reasoning')
    .map((c) => (c.block as { type: 'reasoning'; text: string }).text)
}

function toolCallCount(cs: StreamChunk[]): number {
  return cs.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').length
}

function lastFinish(cs: StreamChunk[]): FinishChunk {
  const f = cs.find((c): c is FinishChunk => c.type === 'finish')
  assert.ok(f !== undefined, 'expected finish chunk')
  return f
}

test('bridged dsh-tools calls summarize once per terminal step inside reasoning without cutting', () => {
  const m = new EventMapper({ runId: 'run-bridge', cutOnTool: true, useCodeWrapper: false })
  const runningEv = {
    kind: 'step',
    stepKey: 's1',
    stepKind: 'tool',
    state: 'RUNNING',
    text: '',
    tool: { name: 'mcp_dsh-tools-59474-41b5ef148d2a_grep', args: { pattern: 'SECRET_ARG' } },
  }
  const chunks = mapAll(m, [
    { kind: 'step', stepKey: 't0', stepKind: 'thinking', text: 'checking repo', fragment: true },
    { ...runningEv, state: 'ACTIVE' },
    runningEv,
    {
      kind: 'step',
      stepKey: 's1',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: {
        name: 'mcp_dsh-tools-59474-41b5ef148d2a_grep',
        args: { pattern: 'SECRET_ARG' },
        output: 'SECRET_OUTPUT',
      },
    },
    // Duplicate DONE for the same stepKey must be ignored.
    {
      kind: 'step',
      stepKey: 's1',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: { name: 'mcp_dsh-tools-59474-41b5ef148d2a_grep', args: {}, output: 'DUP' },
    },
    { kind: 'step', stepKey: 't1', stepKind: 'thinking', text: 'found match', fragment: true },
    { kind: 'step', stepKey: 'ans', stepKind: 'text', text: 'done', fragment: true },
    { kind: 'result', ok: true, response: 'done', conversationId: 'c1', usage: {} },
  ])

  assert.equal(toolCallCount(chunks), 0, 'bridged call must not cut host step')
  assert.equal((runningEv.tool as { output?: unknown }).output, undefined, 'RUNNING bridged call must not run fallback rewrite')
  assert.equal(lastFinish(chunks).reason.kind, 'stop')

  const reasoning = reasoningBlocks(chunks)
  assert.equal(reasoning.length, 1, 'thinking and bridged summary stay in one reasoning block')
  assert.equal(reasoning[0], 'checking repo\n[dsh tool] grep (ok)\nfound match')
  assert.ok(!reasoning[0]!.includes('59474'))
  assert.ok(!reasoning[0]!.includes('41b5ef148d2a'))
  assert.ok(!reasoning[0]!.includes('SECRET_ARG'))
  assert.ok(!reasoning[0]!.includes('SECRET_OUTPUT'))
})

test('adjacent identical bridged summaries coalesce and statuses normalize to ok/error/cancelled', () => {
  const m = new EventMapper({ runId: 'run-coalesce', cutOnTool: true, useCodeWrapper: false })
  const chunks = mapAll(m, [
    {
      kind: 'step', stepKey: 'r1', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: { file_path: 'a' } },
    },
    {
      kind: 'step', stepKey: 'r2', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: { file_path: 'b' } },
    },
    {
      kind: 'step', stepKey: 'r3', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: { file_path: 'c' } },
    },
    {
      kind: 'step', stepKey: 'e1', stepKind: 'tool', state: 'ERROR', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_edit', args: {}, error: 'boom' },
    },
    {
      kind: 'step', stepKey: 'c1', stepKind: 'tool', state: 'CANCELLED', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_pwsh', args: {} },
    },
    {
      kind: 'step', stepKey: 'w1', stepKind: 'tool', state: 'DONE', text: '',
      tool: {
        name: 'call_mcp_tool',
        args: { ServerName: 'dsh-tools-59474-abcdef12', ToolName: 'bad name\n' + 'x'.repeat(80), Arguments: { secret: 1 } },
      },
    },
    { kind: 'result', ok: true, response: 'ok', conversationId: 'c2', usage: {} },
  ])

  const reasoning = reasoningBlocks(chunks)
  assert.equal(reasoning.length, 1)
  const expectedSafe = ('badname' + 'x'.repeat(80)).slice(0, 64)
  assert.equal(
    reasoning[0],
    `[dsh tool] read (ok) (×3)\n[dsh tool] edit (error)\n[dsh tool] pwsh (cancelled)\n[dsh tool] ${expectedSafe} (ok)\n`,
  )
})

test('useCodeWrapper true keeps bridged dsh-tools calls out of reasoning (PTC trace owns them)', () => {
  const m = new EventMapper({ runId: 'run-ptc', cutOnTool: true, useCodeWrapper: true })
  const chunks = mapAll(m, [
    { kind: 'step', stepKey: 't0', stepKind: 'thinking', text: 'checking repo', fragment: true },
    {
      kind: 'step', stepKey: 'r1', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: { file_path: 'SECRET_ARG' } },
    },
    {
      kind: 'step', stepKey: 'r2', stepKind: 'tool', state: 'DONE', text: '',
      tool: {
        name: 'mcp_dsh-tools-59474-abcdef12_read',
        args: { file_path: 'SECRET_ARG' },
        output: 'SECRET_OUTPUT',
      },
    },
    {
      kind: 'step', stepKey: 'e1', stepKind: 'tool', state: 'ERROR', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_edit', args: {}, error: 'boom' },
    },
    {
      kind: 'step', stepKey: 'w1', stepKind: 'tool', state: 'DONE', text: '',
      tool: {
        name: 'call_mcp_tool',
        args: { ServerName: 'dsh-tools-59474-abcdef12', ToolName: 'bad name\n' + 'x'.repeat(80), Arguments: { secret: 1 } },
      },
    },
    { kind: 'step', stepKey: 't1', stepKind: 'thinking', text: 'found match', fragment: true },
    { kind: 'step', stepKey: 'ans', stepKind: 'text', text: 'done', fragment: true },
    { kind: 'result', ok: true, response: 'done', conversationId: 'c2', usage: {} },
  ])

  assert.equal(toolCallCount(chunks), 0, 'PTC bridged calls must not cut host steps')
  assert.equal(lastFinish(chunks).reason.kind, 'stop')
  const reasoning = reasoningBlocks(chunks)
  assert.deepEqual(reasoning, ['checking repofound match'])
  for (const block of reasoning) {
    assert.ok(!block.includes('[dsh tool]'))
    assert.ok(!block.includes('SECRET_ARG'))
    assert.ok(!block.includes('SECRET_OUTPUT'))
    assert.ok(!block.includes('59474'))
    assert.ok(!block.includes('41b5ef148d2a'))
  }
})

test('native ACP ask_question after a bridged call still synthesizes the host question card', () => {
  const m = new EventMapper({ runId: 'run-ask', cutOnTool: true, supportsAskUser: 'direct' })
  const chunks = mapAll(m, [
    {
      kind: 'step',
      stepKey: 'b1',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: {} },
    },
    {
      kind: 'step',
      stepKey: 'a1',
      stepKind: 'tool',
      state: 'DONE',
      text: '',
      tool: {
        name: 'ask_question',
        args: { questions: [{ question: 'Pick one?', options: ['A', 'B'], is_multi_select: false }] },
        output: '',
      },
      raw: { sessionUpdate: 'tool_call_update', toolCallId: 'a1', name: 'ask_question' },
    },
    { kind: 'result', ok: true, response: '', conversationId: 'c3', usage: {} },
  ])

  assert.deepEqual(reasoningBlocks(chunks), ['[dsh tool] read (ok)\n'])
  assert.equal(lastFinish(chunks).reason.kind, 'tool-calls')
  const toolEnd = chunks.find((c): c is BlockEndChunk => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(toolEnd !== undefined)
  assert.equal((toolEnd.block as { type: 'tool-call'; name: string }).name, 'ask_user_question')
})

test('non-bridged native tool still cuts a mirror tool-call block', () => {
  const m = new EventMapper({ runId: 'run-native', cutOnTool: true, useCodeWrapper: false })
  const chunks = mapAll(m, [
    {
      kind: 'step', stepKey: 'b1', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'mcp_dsh-tools-59474-abcdef12_read', args: {} },
    },
    {
      kind: 'step', stepKey: 'n1', stepKind: 'tool', state: 'DONE', text: '',
      tool: { name: 'view_file', args: { AbsolutePath: 'a.ts' }, output: 'code' },
    },
  ])

  assert.deepEqual(reasoningBlocks(chunks), ['[dsh tool] read (ok)\n'])
  assert.equal(toolCallCount(chunks), 1)
  assert.equal(m.isFinished, true)
})
