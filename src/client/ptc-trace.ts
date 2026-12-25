// Compact PTC (run_code) tool-dispatch trace in the turn tail.
//
// In code mode the host persists every bridged dsh-tools call as native
// `tool/ptc-dispatch-start` / `tool/ptc-dispatch` session events. The reasoning
// stream no longer mirrors them as `[dsh tool]` lines, so this slot renders a
// collapsed, sanitized outline without subscribing to streaming tokens.

import { translateOr } from './i18n-bridge.ts'
import { h, useEffect, useState } from './react.ts'
import { service, type ClientContextLike } from './translate-context.ts'
import {
	extractTurnPtcCalls,
	isWindowPtcDispatchEntry,
	type PtcCallStatus,
	type PtcTraceCall,
} from './ptc-trace-extract.ts'

export { extractTurnPtcCalls, isWindowPtcDispatchEntry } from './ptc-trace-extract.ts'
export type { PtcCallStatus, PtcTraceCall } from './ptc-trace-extract.ts'

export const PTC_TRACE_STYLE_ID = 'dsh-agy-link-ptc-trace-css-v1'

export interface PtcTraceView {
	readonly calls: readonly PtcTraceCall[]
	readonly partial: boolean
}

type Rec = Record<string, unknown>

interface SessionsServiceLike {
	binding?: (sessionId: string) => unknown
}

interface EventSourceLike {
	getSnapshot(): unknown
	subscribe?(listener: () => void): unknown
}

interface SessionState {
	readonly source?: EventSourceLike
	readonly entries?: readonly unknown[]
	readonly revision?: number
}

function isRec(value: unknown): value is Rec {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asEventSource(value: unknown): EventSourceLike | undefined {
	if (!isRec(value) || typeof value.getSnapshot !== 'function') return undefined
	return value as unknown as EventSourceLike
}

function sessionState(ctx: unknown, sessionId: string): SessionState {
	if (!isRec(ctx) || sessionId === '') return {}
	try {
		const sessions = service<SessionsServiceLike>(ctx as unknown as ClientContextLike, 'sessions')
		if (sessions === undefined || typeof sessions.binding !== 'function') return {}
		const binding = sessions.binding(sessionId)
		if (!isRec(binding)) return {}
		const source = asEventSource(binding.eventSource)
		if (source === undefined) return {}
		let snapshot: unknown
		try {
			snapshot = source.getSnapshot()
		} catch {
			return { source }
		}
		if (!isRec(snapshot)) return { source }
		const entries = Array.isArray(snapshot.entries) ? (snapshot.entries as readonly unknown[]) : undefined
		const revision = finiteNumber(snapshot.revision)
		return {
			source,
			...(entries === undefined ? {} : { entries }),
			...(revision === undefined ? {} : { revision }),
		}
	} catch {
		return {}
	}
}

function buildPtcTraceView(
	entries: readonly unknown[] | undefined,
	startSeq: number | undefined,
	endSeq: number | undefined,
	hasTurnEnd: boolean,
): PtcTraceView | null {
	if (entries === undefined) return null
	const calls = extractTurnPtcCalls(entries, startSeq, endSeq, hasTurnEnd)
	if (calls.length === 0) return null
	return { calls, partial: finiteNumber(startSeq) === undefined }
}

// Cache only the compact view keyed weakly by the entries array plus a
// version/window signature; no mounted component retains raw entries in a memo.
const VIEW_CACHE = new WeakMap<object, Map<string, PtcTraceView | null>>()

function cachedTraceView(
	entries: readonly unknown[] | undefined,
	revision: number | undefined,
	startSeq: number | undefined,
	endSeq: number | undefined,
	hasTurnEnd: boolean,
): PtcTraceView | null {
	if (entries === undefined) return null
	const key = `${revision ?? '-'}:${entries.length}:${startSeq ?? ''}|${endSeq ?? ''}|${hasTurnEnd ? 1 : 0}`
	let bucket = VIEW_CACHE.get(entries)
	if (bucket === undefined) {
		bucket = new Map()
		VIEW_CACHE.set(entries, bucket)
	}
	if (bucket.has(key)) return bucket.get(key) ?? null
	const view = buildPtcTraceView(entries, startSeq, endSeq, hasTurnEnd)
	bucket.set(key, view)
	return view
}

export function loadPtcTrace(
	ctx: unknown,
	sessionId: string,
	startSeq: number | undefined,
	endSeq: number | undefined,
	hasTurnEnd = false,
): PtcTraceView | null {
	const state = sessionState(ctx, sessionId)
	return buildPtcTraceView(state.entries, startSeq, endSeq, hasTurnEnd)
}

function propSeq(value: unknown): number | undefined {
	return isRec(value) ? finiteNumber(value.seq) : undefined
}

function isRelevantChange(change: unknown, startSeq: number | undefined, endSeq: number | undefined): boolean {
	if (!isRec(change)) return false
	const kind = change.kind
	if (kind === 'replace' || kind === 'prepend') return true
	if (kind === 'append' && Array.isArray(change.entries)) {
		return change.entries.some((entry) => isWindowPtcDispatchEntry(entry, startSeq, endSeq))
	}
	return false
}

function tr(t: unknown, key: string, fallback: string, params?: Record<string, unknown>): string {
	if (typeof t === 'function') {
		try {
			const value = (t as (k: string, p?: Record<string, unknown>) => unknown)(key, params)
			if (typeof value === 'string' && value !== '' && value !== key) return value
		} catch {
			// fall through to the static fallback
		}
	}
	return translateOr(key, fallback, params)
}

const STATUS_META: Record<PtcCallStatus, { key: string; fallback: string }> = {
	running: { key: 'ptc.statusRunning', fallback: 'running' },
	ok: { key: 'ptc.statusOk', fallback: 'ok' },
	error: { key: 'ptc.statusError', fallback: 'error' },
	incomplete: { key: 'ptc.statusIncomplete', fallback: 'incomplete' },
}

function summarizeNames(calls: readonly PtcTraceCall[]): string {
	const counts = new Map<string, number>()
	for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
	const groups = [...counts.entries()].sort((a, b) => b[1] - a[1])
	const shown = groups.slice(0, 5).map(([name, count]) => `${name}×${count}`)
	if (groups.length > 5) shown.push(`+${groups.length - 5}`)
	return shown.join(', ')
}

function formatDuration(ms: number, t: unknown): string {
	if (!(ms >= 0)) return ''
	if (ms < 1000) return tr(t, 'ptc.durationMs', '{ms} ms', { ms: Math.round(ms) })
	return tr(t, 'ptc.durationSec', '{seconds}s', { seconds: (ms / 1000).toFixed(1) })
}

function renderRow(
	call: PtcTraceCall,
	index: number,
	openFile: ((path: string) => unknown) | undefined,
	t: unknown,
): unknown {
	const canOpen = call.openPath !== undefined && typeof openFile === 'function'
	let target: unknown = null
	if (call.target !== undefined) {
		if (canOpen) {
			target = h(
				'button',
				{
					type: 'button',
					className: 'agy-ptc-target agy-ptc-target--link',
					title: tr(t, 'ptc.openFile', 'Open file'),
					onClick: () => {
						try {
							const result = openFile(call.openPath as string)
							Promise.resolve(result).catch(() => {})
						} catch {
							// the host owns openFile failures
						}
					},
				},
				call.target,
			)
		} else {
			target = h('span', { className: 'agy-ptc-target' }, call.target)
		}
	}
	const duration = call.durationMs === undefined ? '' : formatDuration(call.durationMs, t)
	const status = STATUS_META[call.status]
	return h(
		'li',
		{ key: `${index}:${call.name}:${call.status}`, className: 'agy-ptc-row', 'data-status': call.status },
		h('span', { className: `agy-ptc-dot agy-ptc-dot--${call.status}`, 'aria-hidden': 'true' }),
		h('span', { className: 'agy-ptc-name' }, call.name),
		h('span', { className: 'agy-ptc-status' }, tr(t, status.key, status.fallback)),
		target,
		call.errorCode !== undefined ? h('span', { className: 'agy-ptc-errorcode' }, call.errorCode) : null,
		duration !== '' ? h('span', { className: 'agy-ptc-duration' }, duration) : null,
	)
}

export function PtcTraceTail(props?: Record<string, unknown>): unknown {
	const [open, setOpen] = useState(false)
	const [, setTick] = useState(0)
	const p: Rec = isRec(props) ? props : {}
	const ctx = p.__ctx as ClientContextLike | undefined
	const sessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
	const turn = isRec(p.turn) ? p.turn : undefined
	const startSeq = propSeq(turn?.start)
	const endSeq = propSeq(turn?.end) ?? finiteNumber(p.seq)
	const hasTurnEnd = isRec(turn) && isRec(turn.end)
	const state = sessionState(ctx, sessionId)
	const { source, entries, revision } = state
	const partial = finiteNumber(startSeq) === undefined
	const awaitingData = entries === undefined || entries.length === 0
	const shouldSubscribe =
		sessionId !== '' &&
		source !== undefined &&
		typeof source.subscribe === 'function' &&
		(partial || awaitingData)
	const view = cachedTraceView(entries, revision, startSeq, endSeq, hasTurnEnd)

	useEffect(() => {
		if (!shouldSubscribe || source === undefined || typeof source.subscribe !== 'function') return undefined
		let off: (() => void) | undefined
		const listener = (): void => {
			let snapshot: unknown
			try {
				snapshot = source.getSnapshot()
			} catch {
				return
			}
			if (!isRec(snapshot)) return
			if (!isRelevantChange(snapshot.change, startSeq, endSeq)) return
			setTick((value) => value + 1)
		}
		try {
			const result = source.subscribe(listener)
			if (typeof result === 'function') off = result as () => void
		} catch {
			return undefined
		}
		// Close the render-read -> subscribe race without polling.
		setTick((value) => value + 1)
		return () => {
			if (off !== undefined) {
				try {
					off()
				} catch {
					// the host already tore the source down
				}
			}
		}
	}, [source, sessionId, startSeq, endSeq, hasTurnEnd, shouldSubscribe])

	if (view === null) return null

	const t = p.t
	const openFile = typeof p.openFile === 'function' ? (p.openFile as (path: string) => unknown) : undefined
	const title = tr(t, 'ptc.traceTitle', 'Tool trace')
	const summary = tr(t, 'ptc.summary', '{count} calls ({groups})', {
		count: view.calls.length,
		groups: summarizeNames(view.calls),
	})
	const failed = view.calls.filter((call) => call.status === 'error').length
	const failedSuffix = failed > 0 ? ` · ${tr(t, 'ptc.failed', '{count} failed', { count: failed })}` : ''
	const summaryText = `${title} · ${summary}${failedSuffix}`
	const toggleLabel = open
		? tr(t, 'ptc.collapse', 'Collapse tool trace')
		: tr(t, 'ptc.expand', 'Expand tool trace')
	const accessibleLabel = `${toggleLabel}: ${summaryText}`

	const trigger = h(
		'button',
		{
			type: 'button',
			className: 'agy-ptc-trigger',
			'aria-expanded': open,
			'aria-label': accessibleLabel,
			onClick: () => setOpen(!open),
		},
		h('span', { className: 'agy-ptc-caret', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
		h('span', { className: 'agy-ptc-summary' }, summaryText),
	)

	if (!open) return h('div', { className: 'agy-ptc-trace' }, trigger)

	const rows = view.calls.map((call, index) => renderRow(call, index, openFile, t))
	const panel = h(
		'div',
		{ className: 'agy-ptc-panel', role: 'region', 'aria-label': title },
		view.partial ? h('div', { className: 'agy-ptc-partial' }, tr(t, 'ptc.partial', 'Partial history')) : null,
		h('ul', { className: 'agy-ptc-list' }, rows),
	)
	return h('div', { className: 'agy-ptc-trace' }, trigger, panel)
}

const PTC_TRACE_CSS = `
.agy-ptc-trace { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; max-width: 100%; margin: 2px 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, currentColor); }
.agy-ptc-trigger { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; margin: 0; padding: 2px 6px; font: inherit; color: inherit; text-align: left; background: transparent; border: 1px solid transparent; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer; }
.agy-ptc-trigger:hover, .agy-ptc-trigger:focus-visible { color: var(--dsw-alias-label-secondary, currentColor); background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08)); border-color: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18)); }
.agy-ptc-trigger:focus-visible { outline: 1px solid var(--dsw-alias-border-l2, currentColor); outline-offset: 1px; }
.agy-ptc-caret { flex: none; width: 1em; opacity: 0.7; }
.agy-ptc-summary { min-width: 0; overflow-wrap: anywhere; }
.agy-ptc-panel { box-sizing: border-box; width: 100%; padding: 6px 8px; color: var(--dsw-alias-label-secondary, currentColor); background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.05)); border: 1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18)); border-radius: var(--dsw-radius-sm, 6px); }
.agy-ptc-partial { margin-bottom: 4px; font-size: 11px; color: var(--dsw-alias-label-tertiary, currentColor); opacity: 0.8; }
.agy-ptc-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.agy-ptc-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; min-width: 0; line-height: 1.5; }
.agy-ptc-dot { flex: none; align-self: center; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary, currentColor); opacity: 0.75; }
.agy-ptc-dot--ok { background: var(--dsw-alias-state-success-primary, #2da44e); }
.agy-ptc-dot--error { background: var(--dsw-alias-state-error-primary, #cf222e); }
.agy-ptc-dot--running { background: transparent; border: 1px solid currentColor; }
.agy-ptc-dot--incomplete { background: transparent; border: 1px dashed currentColor; }
.agy-ptc-name { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-primary, currentColor); }
.agy-ptc-status { font-size: 10px; letter-spacing: 0.02em; text-transform: uppercase; color: var(--dsw-alias-label-tertiary, currentColor); }
.agy-ptc-row[data-status='error'] .agy-ptc-status, .agy-ptc-errorcode { color: var(--dsw-alias-state-error-primary, #cf222e); }
.agy-ptc-target { min-width: 0; max-width: 100%; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: inherit; }
.agy-ptc-target--link { margin: 0; padding: 0; background: transparent; border: 0; text-decoration: underline dotted; text-underline-offset: 2px; cursor: pointer; }
.agy-ptc-target--link:hover, .agy-ptc-target--link:focus-visible { color: var(--dsw-alias-label-primary, currentColor); }
.agy-ptc-target--link:focus-visible { outline: 1px solid var(--dsw-alias-border-l2, currentColor); outline-offset: 1px; }
.agy-ptc-errorcode { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10px; }
.agy-ptc-duration { font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--dsw-alias-label-tertiary, currentColor); }
`

export function injectPtcTraceStyles(): void {
	if (typeof document === 'undefined') return
	const existing = document.getElementById(PTC_TRACE_STYLE_ID)
	if (existing !== null) {
		if (existing.textContent !== PTC_TRACE_CSS) existing.textContent = PTC_TRACE_CSS
		return
	}
	const style = document.createElement('style')
	style.id = PTC_TRACE_STYLE_ID
	style.textContent = PTC_TRACE_CSS
	const host = document.head ?? document.documentElement
	if (host) host.appendChild(style)
}

function removePtcTraceStyles(): void {
	if (typeof document === 'undefined') return
	try {
		document.getElementById(PTC_TRACE_STYLE_ID)?.remove()
	} catch {
		// the host may already have torn the document down
	}
}

export function installPtcTraceTail(ctx: ClientContextLike, localeNs: string): () => void {
	injectPtcTraceStyles()
	let disposeSlot: (() => void) | undefined
	const Component = (props?: Record<string, unknown>): unknown => h(PtcTraceTail, { ...(props ?? {}), __ctx: ctx })

	const dispose = (): void => {
		const off = disposeSlot
		disposeSlot = undefined
		if (off === undefined) return
		try {
			off()
		} catch {
			// already torn down with the slot service
		}
	}

	try {
		ctx.slots.inject('conversation.chat.turnTail', () => {
			const off = ctx.slots.register(
				{
					name: 'conversation.chat.turnTail',
					id: 'agy-ptc-trace',
					order: 10,
					locale: localeNs,
					inject: (sessionId: string) => ({ sessionId }),
				},
				Component as never,
			)
			disposeSlot = typeof off === 'function' ? off : undefined
			return dispose
		})
	} catch (e) {
		console.warn('[dsh-agy-link] PTC trace tail unavailable:', e)
		removePtcTraceStyles()
		return () => {}
	}

	return () => {
		dispose()
		removePtcTraceStyles()
	}
}
