# Unattended engine start resumes the last picked model (row 2281)

Status: implemented in the provider-host keeper and the CLI engine daemon. Proven with the
fake-engine CLI integration and, separately, with the real `orvlet-engine` binary and a local
Qwen3 model.

## What the row asks

A background or scripted engine start with no model named serves the previously picked model when
its files match the pinned revisions, says so, and never silently starts a download of the best
model or of newer pinned files.

## Behaviour

- **Picking a model.** Every successful `load` through the provider-host keeper — from the
  desktop app attached to it or from `orvlet engine load` — writes
  `{home}/.orvlet/v2/run/provider-hosts/last-model.json` (mode 0600, private folder). The record
  holds the model id, format, path, byte size, the content revision digest and the pick time.
  The digest is the same identity the engine already uses: the `.revisions/<sha256>` link when
  the model was adopted by `ModelRevisionStore`, else SHA-256 of `flint-int4.json`, else SHA-256
  of the sorted `path:sha256` lines in the download record `.orvlet-model.json`.
- **Unattended start.** `orvlet engine up` (the scripted/background start; the app-started keeper
  does not auto-load) reads that record after the keeper listens. With no model named it:
  1. lists the engine's models;
  2. finds the recorded id by exact id;
  3. recomputes the revision digest and requires it to equal the recorded one;
  4. loads only the id, with no download call.
  The daemon prints `Resuming <model> (picked <time>)` before loading and
  `Serving <model> on 127.0.0.1:<port>` after; `--json` carries a `resume` object.
- **Gone or changed.** A model that is absent, or whose files no longer match the recorded
  revision, leaves the daemon running and idle with a clear sentence naming the model and the
  reason. It never asks the engine for a download, never falls back to a "best" model and never
  uses a newer revision. `engine status` shows no loaded model.
- **No hidden start.** The app-started keeper (on-demand engine for the desktop) keeps its
  current behavior: a load must be requested. Only the CLI daemon's `engine up`, which exists to
  be scripted/background, resumes.

## Limits

- The engine port is kernel-assigned per start (specs/orvlet-engine-loopback-port-selection-v153-row-537.md);
  the daemon reports the port it actually bound. This row resumes the model, not a fixed port.
- The digest covers the model's own download record. A folder changed in place without changing
  any recorded checksum cannot be detected; the engine's own identity check still runs at load.
- If the engine has no `listModels` (an old build), the daemon starts idle rather than guessing.
- A drafter or load setting chosen with the model (context, KV precision, draft model) is not
  replayed: the row names the model, and replaying settings could silently allocate more memory.
  The user's explicit `orvlet engine load <model> [options]` remains the way to set those.

## Acceptance and proof

1. The CLI integration test picks a model through `engine load`, stops the daemon, starts it
   again with no model named, and gets `Resuming` plus a ready status naming that model.
2. The same test removes the model and gets a clear "not available" idle start, with no download
   request.
3. The same test rewrites the model's download record (a different revision) and gets a clear
   "files changed" idle start, with no load and no download.
4. A real engine run does the same with `mlx-community/Qwen3-0.6B-4bit` and answers a chat after
   the resume.

## Executed

- `pnpm exec tsx --test tests/provider-host-last-model.test.ts` — 4 tests, 4 pass.
- `pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/engine-daemon.test.ts` — 4 tests,
  4 pass, including the new unattended-resume test (resumed, changed revision, missing model,
  no download hook).
- Real engine (release `orvlet-engine`, Qwen3-0.6B-4bit in a temp models folder): `engine up`
  resumed `orvlet/owner--tiny-real` on port 54009, `engine chat` answered `ready` (1.31 s first
  token, 19 prompt / 1 output tokens), `downloads.json` was `[]`; a changed checksum and a moved
  folder each left the daemon idle with the reason and no download.
- Raw logs: `docs/parity-workstreams/receipts/k4b-20261029/2281/`.

## Not run

- A desktop restart that auto-loads through the app-started keeper; that path intentionally does
  not auto-load (see "No hidden start").
