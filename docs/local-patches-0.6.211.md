# Local Patches on `dsh-agy-link` `v0.6.211` (2027-01-01)

This branch (`feat/v0.6.211-acp-http-mcp-ptc-perf`) is based directly on upstream tag `v0.6.211` (`52093d54d36ffc732052e68e620954461a5d6e79`) and ports the three verified production patches running on DSH Desktop `0.4.0-rc.2` cleanly into TypeScript source.

> Security hygiene: no local usernames, machine paths, OAuth credentials, tokens, account IDs, or session logs are included in this branch.

## Summary of Patches

| # | Patch | Scope | Reason |
| --- | --- | --- | --- |
| 1 | **ACP Streamable HTTP MCP (`/mcp`)** | `src/host/mcp-http-transport.ts` (new), `src/host/mcp-bridge.ts`, `src/host/acp-session-route.ts`, `src/features/acp/session-ops.ts`, `src/features/acp/session-routes.ts`, `src/features/acp/client.ts`, `src/features/acp/run-attempt.ts`, `src/features/acp/rebuild.ts` | Antigravity ACP Server `1.6.4` only advertises `mcpCapabilities: { http: true }` (no stdio), so it silently ignores stdio `bridge.mjs` entries when `mcpConfigScope === "acp"`. |
| 2 | **PTC `selectBaseRoot` Rebase** | `src/host/mcp-ptc.ts`, `src/host/plugin-wiring.ts` | DSH `0.4.0-rc.2` PTC mode folds tools behind `run_code` and resolves step-scoped bindings via `tools.selectBaseRoot(agent)`. |
| 3 | **Renderer Hidden-Tab Poll Guards** | `src/client/btw.ts`, `src/client/session-view.ts` | Skip the 600ms `/btw` SSE-fallback poll and 2500ms session-view poll when `document.hidden` is true to reduce idle CPU/IPC churn. |

## Detailed Changes

### 1. ACP Streamable HTTP MCP (`/mcp`)

- Added `src/host/mcp-http-transport.ts` to keep `src/host/mcp-bridge.ts` within the 600-line file budget.
- Serves standard Streamable HTTP JSON-RPC 2.0 at `/mcp`:
  - `DELETE /mcp`: returns `204`.
  - `GET /mcp`: Server-Sent Events stream (`: connected`, `notifications/tools/list_changed` when `ToolChangeHub` epoch advances, `: ping` keepalive every 25s, clean abort teardown).
  - `POST /mcp`: handles `initialize` (echoes `protocolVersion` or defaults to `2025-11-25`, advertises `tools: { listChanged: true }`), `ping`, `tools/list`, `tools/call`, notifications (`202`), body-too-large (`413`), parse error (`400`), unknown method (`-32601`).
  - Other HTTP methods return `405` with `Allow: POST, GET, DELETE`.
- Updated `acpMcpServer()` in `src/host/mcp-bridge.ts` to emit `{ type: 'http', name, url: bridge.url + '/mcp', headers: [Authorization, X-DSH-Route, X-DSH-Server-Key] }`.
- Updated `acpSessionServer()` in `src/host/acp-session-route.ts` to append `X-DSH-Session` into `headers` when using HTTP entries (retaining `env` fallback for stdio entries).
- Added `AcpHttpMcpServer` and `AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer` in `src/features/acp/session-ops.ts`, and updated `mcpConfigFingerprint()` to canonicalize `headers` while excluding `x-dsh-route` (case-insensitive).
- Updated `bindAttemptRoute()` in `src/features/acp/session-routes.ts` to read `X-DSH-Route` header before falling back to `DSH_MCP_ROUTE` env.
- Widened `mcpServers` parameter types from `AcpStdioMcpServer` to `AcpMcpServer` across `client.ts`, `run-attempt.ts`, `rebuild.ts`, `session-ops.ts`, and `session-routes.ts`.

For patching an already-installed npm `dsh-agy-link@0.6.211` `dist/index.js` without rebuilding, see [`../patches/acp-http-mcp/README.md`](../patches/acp-http-mcp/README.md).

### 2. PTC `selectBaseRoot` Rebase

- Extended `PtcToolsServiceView` with optional `selectBaseRoot?(agent)` returning `{ bindings?(agent, toolStep?), declaredBy?(toolStep) }`.
- Added `ptcBindings()`, `ptcSchemas()`, and `hasPtcRoot()` in `src/host/mcp-ptc.ts`:
  - Only activates when `step.toolStep` exists, `isPtcCollapsedSchemas(step.schemas)` is true (`[run_code]`), and `svc.selectBaseRoot` is a function.
  - Verifies `root.declaredBy?.(step.toolStep) === true`, compares step-scoped bindings against live bindings by identity, excludes `run_code`, and preserves optional `_meta`.
  - Updates `registryGap()` and `resolveStepSchemas()` to respect PTC base-root resolution.
- Updated `mountHostTools()` mirror-tool availability check in `src/host/plugin-wiring.ts` to fall back to `run_code` + `selectBaseRoot(agent).bindings(agent)` when `agy_tool` is folded inside PTC.

### 3. Renderer Hidden-Tab Poll Guards

- `src/client/btw.ts`: skips `refreshBtwState(sessionId)` on the 600ms SSE-fallback interval when `typeof document !== 'undefined' && document.hidden`.
- `src/client/session-view.ts`: skips `tick()` on the `SESSION_VIEW_POLL_MS` (2500ms) interval when `typeof document !== 'undefined' && document.hidden`.

## Live Dist Artifact Fingerprints (`dsh-agy-link@0.6.211`)

These SHA-256 hashes correspond to the patched production npm bundle installed on DSH Desktop `0.4.0-rc.2`:

| File | Stage | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `dist/index.js` | Stock npm `0.6.211` | `1,485,413` | `443c33cb68da47456a4a5f338d3f9907b78c8b307135b11c800cb0462a5dce14` |
| `dist/index.js` | + PTC `selectBaseRoot` rebase | `1,486,595` | `35fad0ac650d9db41d500721b2411376483cdc30e9a4c92bb86ddd92ce6db82c` |
| `dist/index.js` | + ACP Streamable HTTP `/mcp` (+ local-only `__dshMcpEvent` trace hooks omitted here) | `1,493,698` | `ec3656f0f1d6ccef0b1d2cb1fdb09541df758f8c30db57931fbcd2af3d037b59` |
| `dist/client.js` | Stock npm `0.6.211` | — | `65370728fb149df3bc55d6ccbbdbdd32e9f8e573c2f8c3d9f97aa9f255280173` |
| `dist/client.js` | + `document.hidden` poll guards | `683,847` | `5623fab19084bea5b67d1f58002efb6c12357f778bde98454a78894465448cbe` |

> Note: The live machine's `dist/index.js` also contains temporary `__dshMcpEvent(...)` diagnostic trace hooks (controlled by an opt-in local trace flag). Those debug hooks are intentionally excluded from this fork branch and from `patches/acp-http-mcp/reapply.mjs`, which targets the clean `stock-0.6.211` / post-PTC-rebase anchors.

## Companion Recommended Runtime Overrides (Sanitized)

Non-secret reference values used with this branch (credentials/account ordering omitted):

```json
{
  "transport": "acp",
  "mcpBridge": true,
  "mcpConfigScope": "acp",
  "mcpBridgeScope": "all",
  "mcpToolAllowlist": "",
  "mcpEagerTools": "toolbox",
  "mcpSchemaDoctor": true,
  "mcpUseHostToolPolicy": true,
  "mcpNativeWeb": true,
  "agyIdleKillMs": 300000,
  "nativeSwarm": false,
  "nativeSubagents": false,
  "forwardSystemPrompt": true,
  "builtInMediaPreviewOnly": true,
  "enhanceMediaLinks": true,
  "poolWideCatalog": true,
  "autoWarmup": false,
  "backgroundWakeup": false,
  "lowQuotaCooldown": false,
  "showHeaderBadge": true,
  "showOrchestration": false,
  "showTranslateAction": false,
  "translateDisplay": "card"
}
```
