---
id: external-volume-storage-guard
type: feature
status: active
title: External-Volume Storage Guard and Cache Pinning CLI
references:
  - claim-capsules-and-verifier-receipts
---

# External-Volume Storage Guard and Cache Pinning CLI

This specification defines an offline, deterministic storage-containment guard
(`@orvlet/shared/external-volume-guard`) and light CLI command (`orvlet storage guard`) that
prevent heavy model-making caches, temporary build artifacts, and output directories from spilling
onto the host root volume.

## Ownership and boundaries

- **`packages/shared/src/external-volume-guard.ts`** (subpath export
  `@orvlet/shared/external-volume-guard`): owns the canonical list of 15 cache/temp environment
  variables, path-separator-safe volume containment checks, deterministic external-volume
  environment construction, POSIX-safe shell export formatting, and fail-closed volume/free-space
  evaluation. Uses Node.js built-ins only (`node:fs/promises`, `node:path`) and is not re-exported
  from the renderer root barrel `packages/shared/src/index.ts`.
- **`apps/orvlet-cli/packages/cli/src/storage-command.ts`** (dispatched from
  `apps/orvlet-cli/packages/cli/src/light-commands.ts` as a light CLI command without loading any
  agent runtime, model, or network client): owns CLI flag parsing, process-environment forwarding,
  POSIX export emission, JSON/text reporting, and exit-code mapping.

## Required external-volume environment variables

All 15 cache and temporary environment variables must be absolute paths contained within the
mounted external volume root:

| Variable | Default subpath under `<volume>` |
| --- | --- |
| `TMPDIR` | `tmp` |
| `XDG_CACHE_HOME` | `cache/xdg` |
| `HF_HOME` | `cache/huggingface` |
| `HF_HUB_CACHE` | `cache/huggingface/hub` |
| `HF_DATASETS_CACHE` | `cache/huggingface/datasets` |
| `HF_XET_CACHE` | `cache/huggingface/xet` |
| `GOCACHE` | `cache/go-build` |
| `GOMODCACHE` | `cache/go-mod` |
| `GOPATH` | `cache/gopath` |
| `CARGO_HOME` | `cache/cargo` |
| `CARGO_TARGET_DIR` | `cache/cargo-target` |
| `NPM_CONFIG_CACHE` | `cache/npm` |
| `NODE_COMPILE_CACHE` | `cache/node-compile` |
| `CLANG_MODULE_CACHE_PATH` | `cache/clang-modules` |
| `SWIFTPM_MODULECACHE_OVERRIDE` | `cache/swiftpm-modules` |

## Invariants and failure semantics

1. **Mounted external volume:** `volumePath` must exist on disk as a directory (`volume_not_mounted`
   otherwise). Its canonical real path is resolved with `realpath`.
2. **Path-separator-safe containment (`isPathWithinVolume`):** candidate paths must be absolute and
   either equal to the canonical volume path or begin with `<volumeRealPath><path.sep>`. Prefix
   collisions such as `/Volumes/Vol` matching `/Volumes/Vol2` are rejected. Existing ancestor
   symlinks are resolved before comparison so symlink escapes out of the volume fail closed.
3. **Complete environment pinning:** every one of the 15 `REQUIRED_EXTERNAL_ENV_VARS` must be set
   to a non-empty absolute path inside the mounted external volume (`missing_env_var`,
   `relative_env_path`, `env_path_outside_volume`).
4. **Target path containment:** every optional target path in `targetPaths` (for example checkpoint
   or dataset output directories) must be an absolute path inside the mounted external volume
   (`target_path_outside_volume`).
5. **Root volume free-space floor:** checks available bytes on `/` via `statfs("/")` (or
   `rootFreeBytesOverride` in deterministic unit tests) against `minRootFreeGiB` (default `20` GiB)
   and fails closed with `root_disk_low_space` when below the floor.
6. **POSIX-safe shell export formatting (`formatExternalVolumeEnvExports`):** emits
   `export VAR='...'` lines with single quotes properly escaped (`'\''`), safe for volume names
   containing spaces and punctuation (such as `/Volumes/External Drive+`).

## Light CLI surface

```text
orvlet storage guard --volume <dir> [--target <path>]... [--min-root-free-gib <n>] [--emit-env] [--json]
```

- Pure local filesystem/env inspection; writes nothing, spawns nothing, makes no network calls.
- With `--emit-env`: verifies `--volume` is a mounted directory and prints the 15 POSIX `export`
  lines (or JSON when `--json` is also passed), exiting `0`. Exits `1` if `--volume` is missing or
  not mounted.
- Without `--emit-env`: runs `evaluateExternalVolumeGuard` against the current process environment,
  optional repeatable `--target` paths, and `--min-root-free-gib`. Exits `0` when `ok === true`,
  and exits `1` on any guard violation, unmounted volume, or invalid arguments.

## Acceptance

Pure-CPU unit tests verify path-separator boundary containment (`/Volumes/Vol` vs `/Volumes/Vol2`),
symlink escape rejection, all 15 environment variables, root free-space floor failure via
`rootFreeBytesOverride`, target containment, POSIX export quoting for spaces/special characters,
and light CLI exit codes (`0` pass / `--emit-env`, `1` violation / unmounted volume / bad args).
