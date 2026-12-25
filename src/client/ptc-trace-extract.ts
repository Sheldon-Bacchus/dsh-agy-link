// Pure PTC dispatch trace extraction and sanitization rules.
//
// Kept DOM/React-free so the seq slicing, merge, status and redaction rules
// stay directly unit-testable without mounting the turnTail component.

export type PtcCallStatus = 'running' | 'ok' | 'error' | 'incomplete'

export interface PtcTraceCall {
	readonly name: string
	readonly status: PtcCallStatus
	readonly target?: string
	readonly durationMs?: number
	readonly errorCode?: string
	/** Absolute path used only as an openFile() click target; never rendered. */
	readonly openPath?: string
}

type Rec = Record<string, unknown>

interface AccCall {
	name: string
	status: PtcCallStatus
	target?: string
	openPath?: string
	errorCode?: string
	startTime?: number
	endTime?: number
}

interface DerivedTarget {
	target?: string
	openPath?: string
}

const PTC_START = 'tool/ptc-dispatch-start'
const PTC_END = 'tool/ptc-dispatch'
const PTC_DISPATCH_PREFIX = 'tool/ptc-dispatch'

const FILE_TOOLS = new Set([
	'read',
	'write',
	'edit',
	'view_file',
	'open_file',
	'read_file',
	'write_file',
	'edit_file',
])
const SEARCH_TOOLS = new Set(['grep', 'glob'])
const FILE_PATH_KEYS = ['file_path', 'path', 'filePath'] as const

const CREDENTIAL_RE = /\b(?:token|password|secret|key|auth)\s*=|--user\b|(?:^|\s)-u(?:\s|$)/i
const AUTH_WORD_RE = /\bauthorization\b|\bbearer\s+/i
const COMMAND_LIKE_RE = /[;&|`$<>]|(?:^|\s)--?[A-Za-z][\w-]*|(?:^|\s)(?:curl|wget|powershell|pwsh|cmd|bash|sh|zsh|python|node|rm|del|move|copy|Invoke-[A-Za-z]+|Get-[A-Za-z]+|Set-[A-Za-z]+)\b/i

const SECRET_PATTERNS: readonly RegExp[] = [
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{4,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{6,}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{6,}\b/g,
	/\bAKIA[0-9A-Z]{8,}\b/g,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/\b(?:https?|wss?|ftp):\/\/\S+/gi,
	/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g,
	/\blocalhost:\d{2,5}\b/gi,
	/\b[A-Za-z][A-Za-z0-9.-]*:\d{2,5}\b/g,
]

function isRec(value: unknown): value is Rec {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(obj: Rec, key: string): unknown {
	return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function truncate(value: string, max: number): string {
	return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

function oneLine(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function redactSecrets(value: string): string {
	let out = value
	for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]')
	out = out.replace(/\b[0-9a-fA-F]{20,}\b/g, '[redacted]')
	out = out.replace(/[A-Za-z0-9_-]{24,}/g, (token) => (/[A-Za-z]/.test(token) && /\d/.test(token) ? '[redacted]' : token))
	return out
}

function sanitizeNameValue(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined
	const safe = redactSecrets(oneLine(raw)).replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 48)
	return safe === '' ? undefined : safe
}

function sanitizeToolName(raw: unknown): string {
	return sanitizeNameValue(raw) ?? 'tool'
}

interface ParsedPath {
	readonly normalized: string
	readonly basename: string
	readonly relative: string
	readonly absolute: boolean
}

function safePath(raw: unknown): ParsedPath | undefined {
	if (typeof raw !== 'string' || raw.length > 400) return undefined
	// Reject raw control characters, credentials, URL/query shapes and commands
	// BEFORE slicing or taking tail segments so no unsafe fragment is ever
	// mistaken for a safe basename.
	if (/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(raw)) return undefined
	const value = raw.trim()
	if (value === '') return undefined
	if (redactSecrets(value) !== value) return undefined
	if (value.includes('://')) return undefined
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) return undefined
	if (/[?#=]/.test(value)) return undefined
	if (CREDENTIAL_RE.test(value) || AUTH_WORD_RE.test(value) || COMMAND_LIKE_RE.test(value)) return undefined

	const normalized = value.replace(/\\/g, '/')
	if (normalized.startsWith('//')) return undefined
	if (/(^|\/)\.\.(\/|$)/.test(normalized)) return undefined
	const drive = /^[A-Za-z]:\//.test(normalized)
	const rest = drive ? normalized.slice(2) : normalized
	if (rest.includes(':')) return undefined
	const parts = normalized.split('/').filter((part) => part !== '' && part !== '.')
	if (parts.length === 0) return undefined
	if (parts.some((part) => /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(part.trimEnd()))) return undefined
	const basename = parts[parts.length - 1] as string
	if (basename === '' || basename === '.' || basename === '..' || basename.includes(':')) return undefined
	return {
		normalized,
		basename: truncate(redactSecrets(basename), 80),
		relative: truncate(redactSecrets(parts.slice(-3).join('/')), 80),
		absolute: drive || normalized.startsWith('/'),
	}
}

function readArgs(raw: unknown): Rec | undefined {
	if (isRec(raw)) return raw
	if (typeof raw !== 'string' || raw.length > 65536) return undefined
	const trimmed = raw.trim()
	if (!trimmed.startsWith('{')) return undefined
	try {
		const parsed: unknown = JSON.parse(trimmed)
		return isRec(parsed) ? parsed : undefined
	} catch {
		return undefined
	}
}

function deriveTarget(toolName: string, rawArgs: unknown): DerivedTarget {
	const args = readArgs(rawArgs)
	if (args === undefined) return {}
	const lower = toolName.toLowerCase()

	if (FILE_TOOLS.has(lower)) {
		for (const key of FILE_PATH_KEYS) {
			const raw = own(args, key)
			if (raw === undefined) continue
			const parsed = safePath(raw)
			if (parsed === undefined) return {}
			const target = parsed.absolute ? parsed.basename : parsed.relative
			return parsed.absolute ? { target, openPath: parsed.normalized } : { target }
		}
		return {}
	}
	if (SEARCH_TOOLS.has(lower)) {
		const raw = own(args, 'path')
		if (raw === undefined) return {}
		const parsed = safePath(raw)
		return parsed === undefined ? {} : { target: parsed.basename }
	}
	// Shell tools and unknown tools never surface free text (command,
	// description, query, pattern, name or arbitrary argument values).
	return {}
}

function asEvent(entry: unknown): Rec | undefined {
	if (!isRec(entry)) return undefined
	const inner = entry.event
	if (isRec(inner) && typeof inner.type === 'string') return inner
	if (typeof entry.type === 'string') return entry
	return undefined
}

function eventSeqOf(entry: unknown): number | undefined {
	if (!isRec(entry)) return undefined
	const candidate = isRec(entry.event) ? entry.event : entry
	return finiteNumber(candidate.seq)
}

function lowerBound(entries: readonly unknown[], target: number): number {
	let lo = 0
	let hi = entries.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		const seq = eventSeqOf(entries[mid])
		if (seq !== undefined && seq >= target) hi = mid
		else lo = mid + 1
	}
	return lo
}

function upperBound(entries: readonly unknown[], target: number): number {
	let lo = 0
	let hi = entries.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		const seq = eventSeqOf(entries[mid])
		if (seq !== undefined && seq > target) hi = mid
		else lo = mid + 1
	}
	return lo
}

function isPtcDispatchEvent(entry: unknown): boolean {
	const ev = asEvent(entry)
	if (ev === undefined || typeof ev.type !== 'string' || !ev.type.startsWith(PTC_DISPATCH_PREFIX)) return false
	const data = isRec(ev.data) ? ev.data : undefined
	if (data === undefined) return false
	const root = own(data, 'rootCallId')
	return typeof root === 'string' && root.startsWith('agy-mcp-')
}

/** True when an eventSource delta is a PTC dispatch inside the observed turn window. */
export function isWindowPtcDispatchEntry(
	entry: unknown,
	startSeq: number | undefined,
	endSeq: number | undefined,
): boolean {
	if (!isPtcDispatchEvent(entry)) return false
	const ev = asEvent(entry)
	const seq = ev === undefined ? undefined : finiteNumber(ev.seq)
	if (seq === undefined) return false
	const start = finiteNumber(startSeq)
	const end = finiteNumber(endSeq)
	if (start !== undefined && seq < start) return false
	if (end !== undefined && seq > end) return false
	return true
}

/**
 * Extract and merge `agy-mcp-` PTC dispatch calls in the inclusive seq window.
 *
 * Entries may be raw session events or `{ type: 'event', event }` window rows.
 * A binary search locates the window, so the cost is O(log n + window).
 * When `hasTurnEnd` is true, an unpaired start is marked `incomplete` rather
 * than pretending it is still running.
 */
export function extractTurnPtcCalls(
	entries: readonly unknown[],
	startSeq: number | undefined,
	endSeq: number | undefined,
	hasTurnEnd = false,
): PtcTraceCall[] {
	if (!Array.isArray(entries) || entries.length === 0) return []
	const hasStart = finiteNumber(startSeq) !== undefined
	const hasEnd = finiteNumber(endSeq) !== undefined
	const from = hasStart ? lowerBound(entries, startSeq as number) : 0
	const to = hasEnd ? upperBound(entries, endSeq as number) : entries.length
	if (from >= to) return []

	const merged = new Map<string, AccCall>()
	for (let i = from; i < to; i++) {
		const ev = asEvent(entries[i])
		if (ev === undefined) continue
		const kind = ev.type
		if (kind !== PTC_START && kind !== PTC_END) continue
		const data = isRec(ev.data) ? ev.data : undefined
		if (data === undefined) continue
		const root = own(data, 'rootCallId')
		if (typeof root !== 'string' || !root.startsWith('agy-mcp-')) continue
		const subCallId = own(data, 'subCallId')
		if (typeof subCallId !== 'string' || subCallId === '') continue

		const rawName = own(data, 'name')
		const name = sanitizeToolName(rawName)
		const derived = deriveTarget(typeof rawName === 'string' ? rawName : '', own(data, 'arguments'))
		const time = finiteNumber(ev.time)
		let acc = merged.get(subCallId)

		if (kind === PTC_START) {
			if (acc === undefined) {
				acc = { name, status: 'running' }
				merged.set(subCallId, acc)
			} else if (acc.status === 'running' || acc.name === 'tool') {
				acc.name = name
			}
			if (time !== undefined && (acc.startTime === undefined || time < acc.startTime)) acc.startTime = time
			if (derived.target !== undefined) {
				acc.target = derived.target
				acc.openPath = derived.openPath
			}
			continue
		}

		if (acc === undefined) {
			acc = { name, status: 'running' }
			merged.set(subCallId, acc)
		}
		acc.name = name
		if (derived.target !== undefined) {
			acc.target = derived.target
			acc.openPath = derived.openPath
		}
		const err = own(data, 'error')
		const isError = own(data, 'isError') === true || (err !== undefined && err !== null)
		acc.status = isError ? 'error' : 'ok'
		if (isError) {
			const code = isRec(err) ? own(err, 'code') : undefined
			if (typeof code === 'string') {
				const safeCode = redactSecrets(oneLine(code)).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40)
				if (safeCode !== '') acc.errorCode = safeCode
			}
		}
		if (time !== undefined) acc.endTime = time
	}

	const calls: PtcTraceCall[] = []
	for (const acc of merged.values()) {
		const status: PtcCallStatus = acc.status === 'running' && hasTurnEnd ? 'incomplete' : acc.status
		const call: {
			name: string
			status: PtcCallStatus
			target?: string
			durationMs?: number
			errorCode?: string
			openPath?: string
		} = { name: acc.name, status }
		if (acc.target !== undefined) call.target = acc.target
		if (acc.startTime !== undefined && acc.endTime !== undefined && acc.endTime >= acc.startTime) {
			call.durationMs = acc.endTime - acc.startTime
		}
		if (acc.errorCode !== undefined) call.errorCode = acc.errorCode
		if (acc.openPath !== undefined) call.openPath = acc.openPath
		calls.push(call)
	}
	return calls
}
