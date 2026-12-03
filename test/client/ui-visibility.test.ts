// Issue #105: the header status badge and the per-message "translate to plain
// language" button are user-hideable. These tests drive the real components
// (SSR for the header, jsdom-free pure helpers for the visibility rule) instead
// of string-matching a bundle, so a refactor cannot silently drop the switch.
import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	disposeStatusPolling,
	isUiVisible,
	publishStatusSnapshot,
	type StatusPayload,
} from '../../src/client/status.ts';
import { createSessionStatus } from '../../src/client/sections/SessionStatus.ts';
import { renderNativeSubagentsRow, RuntimeControlsSection } from '../../src/client/sections/RuntimeControlsRows.ts';
import { renderVisibilityRows } from '../../src/client/sections/VisibilityRows.ts';

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

const locale = {
	subscribe: () => () => {},
	bind: () => (key: string) => key,
};

const SettingsSection = () => null;

function renderBadge(): string {
	const Badge = createSessionStatus(locale, SettingsSection);
	return renderToStaticMarkup(createElement(Badge));
}

test('isUiVisible is opt-out: only an explicit false hides an affordance', () => {
	assert.equal(isUiVisible(null, 'showHeaderBadge'), true, 'no status yet (startup) stays visible')
	assert.equal(isUiVisible(undefined, 'showTranslateAction'), true)
	assert.equal(isUiVisible({}, 'showHeaderBadge'), true, 'older hosts without the field stay visible')
	assert.equal(isUiVisible({ showTranslateAction: true }, 'showTranslateAction'), true)
	assert.equal(isUiVisible({ showTranslateAction: false }, 'showTranslateAction'), false)
	assert.equal(isUiVisible({ showHeaderBadge: false }, 'showHeaderBadge'), false)
	assert.equal(isUiVisible({ showOrchestration: false }, 'showOrchestration'), false)
	assert.equal(isUiVisible({}, 'showOrchestration'), true)
	// The switches are independent.
	assert.equal(isUiVisible({ showHeaderBadge: false }, 'showTranslateAction'), true)
	assert.equal(isUiVisible({ showOrchestration: false }, 'showHeaderBadge'), true)
	// Issue #258: the native-subagent capability gate uses the same opt-out rule
	// (an older host that never reports the field keeps the pill).
	assert.equal(isUiVisible({}, 'nativeSubagents'), true)
	assert.equal(isUiVisible({ nativeSubagents: true }, 'nativeSubagents'), true)
	assert.equal(isUiVisible({ nativeSubagents: false }, 'nativeSubagents'), false)
	assert.equal(isUiVisible({ nativeSubagents: false }, 'showOrchestration'), true)
	assert.equal(isUiVisible({ showOrchestration: false }, 'nativeSubagents'), true)
})

type ToggleRow = { props: { right: { props: { children: Array<{ props: { variant: string; disabled: boolean; onClick: () => void } }> } } } }

test('issue #258: the runtime native-subagent switch defaults on and writes nativeSubagents', () => {
	const written: Array<[string, unknown]> = []
	const base = {
		t: ((key: string) => key) as never,
		status: {} as StatusPayload,
		loadingAction: null,
		setCfg: async (key: string, value: unknown) => { written.push([key, value]) },
	}
	const row = renderNativeSubagentsRow(base) as ToggleRow
	const buttons = row.props.right.props.children
	assert.equal(buttons[0]!.props.variant, 'segActive', 'a missing field means on (opt-out, never a silent block)')
	assert.equal(buttons[1]!.props.variant, 'seg')
	for (const button of buttons) button.props.onClick()
	assert.deepEqual(written, [['nativeSubagents', true], ['nativeSubagents', false]])

	const off = renderNativeSubagentsRow({ ...base, status: { nativeSubagents: false } as StatusPayload }) as ToggleRow
	assert.equal(off.props.right.props.children[0]!.props.variant, 'seg')
	assert.equal(off.props.right.props.children[1]!.props.variant, 'segActive')

	// A write in flight disables both halves, like every other bool row.
	const busy = renderNativeSubagentsRow({ ...base, loadingAction: 'config:nativeSubagents' }) as ToggleRow
	assert.equal(busy.props.right.props.children[0]!.props.disabled, true)
	assert.equal(busy.props.right.props.children[1]!.props.disabled, true)

	// The runtime card actually hosts it, so the switch is reachable without
	// hand-editing runtime-overrides.json.
	const card = renderToStaticMarkup(createElement(RuntimeControlsSection, base))
	assert.match(card, /config\.nativeSubagentsDesc/)
})

test('issue #258: nativeSubagents=false removes the header subagent pill but keeps the badge', () => {
	const Badge = createSessionStatus(locale as never, SettingsSection as never)
	const payload = (nativeSubagents: boolean): StatusPayload => ({
		showHeaderBadge: true,
		showOrchestration: true,
		nativeSubagents,
		subagents: [{
			session: 's1', total: 1, running: 1,
			items: [{ role: 'Builder', lastAction: 'building', running: true, typeName: 'godot-game-builder', conversationId: 'sub-1' }],
		}],
	} as unknown as StatusPayload)
	try {
		publishStatusSnapshot(payload(true))
		const on = renderToStaticMarkup(createElement(Badge, { sessionId: 's1' }))
		assert.match(on, /agy-session-status-btn/, 'the badge is a separate switch')
		assert.match(on, /agy-subagent-chain/, 'live subagents keep their pill while agy native subagents are allowed')

		publishStatusSnapshot(payload(false))
		const off = renderToStaticMarkup(createElement(Badge, { sessionId: 's1' }))
		assert.match(off, /agy-session-status-btn/)
		assert.doesNotMatch(off, /agy-subagent-chain/, 'blocked native subagents (and their pill) must not render')

		publishStatusSnapshot(payload(true))
		assert.match(renderToStaticMarkup(createElement(Badge, { sessionId: 's1' })), /agy-subagent-chain/, 're-enabling restores the pill')
	} finally {
		publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true })
		disposeStatusPolling()
	}
})

test('visibility rows: switches render and write the correct config keys', () => {
	const written: Array<[string, unknown]> = []
	const rows = renderVisibilityRows({
		t: ((key: string) => key) as never,
		status: { showHeaderBadge: false, showOrchestration: false, showTranslateAction: true },
		loadingAction: 'config:showHeaderBadge',
		setCfg: async (key, value) => { written.push([key, value]) },
	}) as Array<{ props: { right: { props: { children: Array<{ props: { onClick: () => void; disabled: boolean; variant: string } }> } } } }>
	assert.equal(rows.length, 4)
	const html = renderToStaticMarkup(createElement('div', null, ...rows))
	assert.match(html, /config\.showHeaderBadge/)
	assert.match(html, /config\.showOrchestration/)
	assert.match(html, /config\.showTranslateAction/)
	assert.match(html, /config\.translateDisplay/)

	// The hidden row marks "off" active and disables its buttons while a write
	// is in flight; the visible row marks "on" active.
	const headerButtons = rows[0]!.props.right.props.children
	assert.equal(headerButtons[0]!.props.variant, 'seg')
	assert.equal(headerButtons[1]!.props.variant, 'segActive')
	assert.equal(headerButtons[0]!.props.disabled, true)
	const orchestrationButtons = rows[1]!.props.right.props.children
	assert.equal(orchestrationButtons[0]!.props.variant, 'seg')
	assert.equal(orchestrationButtons[1]!.props.variant, 'segActive')
	const translateButtons = rows[2]!.props.right.props.children
	assert.equal(translateButtons[0]!.props.variant, 'segActive')
	assert.equal(translateButtons[0]!.props.disabled, false)
	// Display mode defaults to the card when the status omits it.
	const displayButtons = rows[3]!.props.right.props.children
	assert.equal(displayButtons[0]!.props.variant, 'segActive')
	assert.equal(displayButtons[1]!.props.variant, 'seg')

	for (const row of rows) {
		for (const button of row.props.right.props.children) button.props.onClick()
	}
	assert.deepEqual(written, [
		['showHeaderBadge', true], ['showHeaderBadge', false],
		['showOrchestration', true], ['showOrchestration', false],
		['showTranslateAction', true], ['showTranslateAction', false],
		['translateDisplay', 'card'], ['translateDisplay', 'replace'],
	])
})

test('issue #105: an explicit status opt-out removes the header badge but keeps the console portal', () => {
	try {
		publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true } satisfies StatusPayload)
		assert.match(renderBadge(), /agy-session-status-btn/, 'badge is visible by default')

		publishStatusSnapshot({ showHeaderBadge: false } satisfies StatusPayload)
		assert.doesNotMatch(renderBadge(), /agy-session-status-btn/, 'badge must not render when hidden')

		publishStatusSnapshot({ showHeaderBadge: true } satisfies StatusPayload)
		assert.match(renderBadge(), /agy-session-status-btn/, 'turning the switch back on restores the badge')
	} finally {
		publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true } satisfies StatusPayload)
		disposeStatusPolling()
	}
})
