# Media-edit MCP server with self-verifying tools

Status: feature contract for the parity row "machine-readable tool contract with self-verification
for media edits" (row 1990). Everything runs locally against the `ffmpeg` and `ffprobe` binaries
already installed on the Mac. No network, no download, no telemetry.

## Goal

Orvlet ships a local stdio MCP server, `scripts/media-mcp/server.mjs`, that exposes ffmpeg-based
edit tools. Every tool publishes a machine-readable JSON contract and probes its own output with
`ffprobe` before it reports success. A probe that disagrees with the contract reports failure with
the measured values, never success.

## Ownership

- `scripts/media-mcp/contracts.mjs` owns the tool contracts (input schema, output schema,
  constraints). `tools/list` returns them verbatim: `inputSchema`, `outputSchema` and
  `_meta["orvlet/contract"]` (`inputs`, `outputs`, `constraints`, `verifies`).
- `scripts/media-mcp/plan.mjs` turns validated input into an ffmpeg argv and the expectations to check.
- `scripts/media-mcp/verify.mjs` probes the produced file and compares it with the expectations.
- `scripts/media-mcp/run.mjs` owns process execution and the workspace path guard.
- `scripts/media-mcp/server.mjs` owns the MCP protocol surface only.
- The client (the agent host) owns tool approval; this server adds no approval bypass.

## Built-in entry in Settings > MCP

The server ships inside the app and the user enables it with one reviewed click. Nothing is enabled
automatically, nothing is downloaded and ffmpeg is not bundled.

- `packages/desktop/scripts/build-media-mcp.mjs` (`prepare:media-mcp`, part of
  `prepare:runtime-assets`) bundles `scripts/media-mcp/server.mjs` and the MCP SDK into one file,
  `resources/media-mcp/server.mjs`, which `electron-builder` copies to `Resources/media-mcp/`.
- Main (`packages/desktop/src/main/mcpBundledServers/bundledMcpServers.ts`) lists the entry over
  `IPlatformService.listBundledMcpServers` (IPC `orvlet:mcp-bundled-servers`; the preload validates the
  list with `bundledMcpServerListSchema`). The entry exists only when the bundled script is present, so
  a build without it simply offers nothing. It runs the script with the app's own executable in
  `ELECTRON_RUN_AS_NODE=1` mode, so no separate Node install is needed.
- **Click path: Settings > Tools > MCP > Add from > Media editing (ffmpeg).** This opens the normal new
  server form prefilled with the command, the script path and `ELECTRON_RUN_AS_NODE=1`, with a note that
  it runs locally with no network and uses the ffmpeg and ffprobe already installed on the Mac. The
  server is added, and therefore started, only when the user presses Save; it can be turned off or
  removed like any server.
- The server's workspace root is the working directory MCP servers start in (`ORVLET_MEDIA_WORKSPACE`
  can override it in the form); paths outside it are refused as described below.
- Without ffmpeg on the Mac the server starts and each tool reports the missing binary.

## Tools

`media_trim`, `media_concat`, `media_resize`, `media_transcode`, `media_loudness_normalize`,
`media_extract_audio`. Each takes workspace-relative or absolute `input`(s) and `output`, plus an
optional `overwrite` (default false) and an optional `verify` object
(`expect_duration_seconds`, `duration_tolerance_seconds`, `expect_video_codec`, `expect_audio_codec`)
that replaces the derived expectation, so a caller can assert its own intent.

## Rules

1. Paths: every input and output must resolve (after symlink resolution of the existing part) inside
   the workspace root (`ORVLET_MEDIA_WORKSPACE`, default the server's cwd). Anything else is
   rejected before a process starts. Inputs must be regular files.
2. No shell: ffmpeg and ffprobe are spawned with an argv array only. Options never come from user
   strings; paths are passed after `-i` or as the final argument, and a path starting with `-` is
   rejected.
3. Bounded time: each process has a timeout (`ORVLET_MEDIA_TIMEOUT_MS`, default 120000, max 600000)
   and is killed on expiry; the call fails with `timeout`.
4. The output is written to a hidden partial file beside the target and renamed only after the probe
   passes. A failed probe or failed run deletes the partial and leaves any existing target intact.
   An existing target needs `overwrite: true`.
5. Verification always runs: duration within tolerance (default 0.25 s, trim/concat derived from the
   request), expected stream kinds (video/audio present or absent), expected codecs, expected
   dimensions for resize, and for loudness-normalize the integrated loudness measured with
   ffmpeg's `ebur128` filter within `loudness_tolerance_lu` (default 1.0 LU) of the target.
6. Result shape: `{ ok, tool, output, verified, checks: [{ name, expected, actual, pass }], measured }`.
   `ok:false` is returned as an MCP tool result with `isError: true` and the same measured values.
   A result is never `ok:true` with a failing check.
7. Loudness normalize is two-pass `loudnorm` (measure, then apply with the measured values).

## Acceptance scenario

Tests generate tiny clips with ffmpeg `lavfi` sources in a temp dir, start the server over stdio with
the SDK client, and:
1. `tools/list` shows six tools, each with a valid input schema, an output schema and a contract.
2. Each tool runs end to end; the result reports `ok:true` and the independent `ffprobe` of the
   output agrees (duration, streams, dimensions, codec, measured loudness near target).
3. A request with a wrong `verify.expect_video_codec` returns `isError` with `ok:false`, the measured
   codec, and no file left at the output path.
4. Paths outside the workspace, symlink escapes, existing outputs without `overwrite`, and bad
   arguments are rejected without running ffmpeg.

Not proven by these tests: behavior inside the running desktop app (approval prompts, tool
display) and any codec the local ffmpeg build lacks.

`tests/media-mcp-bundled-entry.test.ts` proves the entry list (present only with the script, the
validated shape, the draft Settings opens, no auto-enable and no network field) and that the
bundling script produces a single self-contained `server.mjs` that answers `tools/list` with six
tools when run without `node_modules`. `packages/ui/test/mcpBundledServerEntry.row1990.test.tsx`
proves the Add from menu offers the entry and opens the prefilled form. The real-app fixture
`tests/fixtures/media-mcp-builtin-real-app.row1990.mjs` clicks the entry in an isolated Orvlet profile,
saves it, and calls a tool through the app's agent.
