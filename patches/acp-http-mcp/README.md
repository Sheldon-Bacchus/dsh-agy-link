# `acp-http-mcp` Dist Hot-Patch (`dsh-agy-link@0.6.211`)

Applies the Streamable HTTP JSON-RPC 2.0 `/mcp` bridge directly to an installed npm `dsh-agy-link@0.6.211` `dist/index.js` when rebuilding from TypeScript source is not desired.

For the full source-level implementation, see [`../../docs/local-patches-0.6.211.md`](../../docs/local-patches-0.6.211.md) and [`../../src/host/mcp-http-transport.ts`](../../src/host/mcp-http-transport.ts).

## Usage

```bash
# Dry-run anchor verification
DSH_AGY_LINK_INDEX=/path/to/node_modules/dsh-agy-link/dist/index.js node patches/acp-http-mcp/reapply.mjs --check

# Backup and apply
DSH_AGY_LINK_INDEX=/path/to/node_modules/dsh-agy-link/dist/index.js node patches/acp-http-mcp/reapply.mjs
```

Optionally pass `--target <path>` instead of `DSH_AGY_LINK_INDEX`, and `DSH_AGY_LINK_BACKUP_DIR=<dir>` to control where `index.js.pre-http-mcp.bak` is saved (defaults to the target file's directory).

## Notes

- Verified against `dsh-agy-link@0.6.211` `dist/index.js` (after the PTC `selectBaseRoot` rebase patch; also matches the same minified anchor positions on stock `0.6.211` as long as unique anchors match).
- Idempotent: re-running skips anchors that are already patched.
- Run `node --check <target>` and restart DSH after applying.
