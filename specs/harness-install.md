# Harness install, exec and engine reuse

Rows 2270, 2272, 2282 (`apps/orvlet-cli/packages/cli/src/harness-install.ts`, `harness-run.ts`, `harness-cli.ts`).

## Pinned install (2270)

- OpenCode: the pinned build is `opencode-darwin-arm64@1.19.4` from the npm registry, SHA-256 `79e4e8fc…fa12b`, 63,822,755 bytes. Nothing is downloaded until the user approves (interactive `y`, or `--yes`). A non-interactive run without `--yes` refuses. The archive is hashed before it is unpacked; a different hash deletes it and nothing runs. The verified build lives in `<agent-launchers>/harness-bin/opencode/<version>` with a `.verified.json` record and is reused without a prompt.
- Pi: only `@earendil-works/pi-coding-agent@1.4.0` is installed, from the embedded lockfile (`harness-pi-lock.ts`, every package has an integrity hash) with `npm ci --ignore-scripts`, after approval.
- Moving a pin is a deliberate source change with a new hash; there is no "latest" path.
- Only macOS arm64 OpenCode is pinned today. Other platforms are refused with the pin missing; adding them needs their archive hashes.

## Exec without the engine (2272)

`orvlet launch exec <pi|opencode> [args…]` and `orvlet exec pi|opencode [args…]` run the harness with the Orvlet-owned folders (`specs/harness-runtime.md`), the arguments unchanged, no engine started or probed and no provider registered (no `OPENCODE_CONFIG_CONTENT`, no key). When the first word after `exec` is exactly `pi` or `opencode` it is a harness command, not a prompt.

## Engine reuse (2282)

`orvlet launch <pi|opencode> [--url] [--model] [--key-env] [-- args]` probes `<url>/models`; when the engine answers it is used as is. When nothing answers the command exits 1 and starts nothing. The command never stops an engine: the engine keeps running after the harness quits until the user stops it.

## Evidence

`apps/orvlet-cli/packages/cli/test/harness-run.rows2270.test.ts`; `tests/fixtures/harness-install.rows2270.mjs` (real download, real `npm ci`).
