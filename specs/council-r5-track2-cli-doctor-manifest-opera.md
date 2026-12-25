---
id: council-r5-track2-cli-doctor-manifest-opera
type: module-design
status: active
title: Pure-CPU CLI Commands for Native Floor/MSL Doctor Audits, Model Manifest Inspection, and Opera/Seatbelt Council Gates
references:
  - standalone-desktop
  - council-r2-wave-b1-cli-wiring
  - council-r3-predmg-opera-bus-and-launch
  - council-r4-wave-a4-model-registries-msl-and-mlx-swift
---

# Pure-CPU CLI Commands for Native Floor/MSL Doctor Audits, Model Manifest Inspection, and Opera/Seatbelt Council Gates

## Goal

Define the end-to-end command-line contracts, single domain owners, light-command routing boundaries, failure semantics, and pure-CPU verification scope for wiring Round-2 through Round-4 shared contracts into four runnable `orvlet` CLI surfaces (`#3361`, `#3399`, `#3340`, `#3343`, `#3347`, `#3350`, `#3352`, `#3368`, `#3369`, `#3386`, `#3405`, `#3365`):

1. **`orvlet doctor macos-floor` and `orvlet doctor msl-audit` (`#3361`, `#3399`):** Asynchronous read-only source scanners (`apps/orvlet-cli/packages/cli/src/doctor-native-audit-command.ts`) auditing Swift package deployment floors and macOS 26/27 availability guards via `@orvlet/shared/wave-a/cua-shield-and-macos-floor` (`auditMacOSFloor`), and auditing `.metal` translation units for macOS 27 `LibraryLoad` duplicate threadgroup-size attributes and `>32 KiB` threadgroup storage via `@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync` (`auditMetalLibraryLoadSafety`).
2. **`orvlet model inspect-manifest` (`#3340`, `#3343`, `#3347`, `#3350`, `#3352`, `#3368`, `#3369`, `#3386`, `#3405`):** Asynchronous local manifest and checkpoint preflight CLI (`apps/orvlet-cli/packages/cli/src/model-manifest-command.ts`) evaluating `config.json` files or model directories against the Wave A3/A4 pure-CPU family registries, sub-4-bit/MXFP4/RCO/JANG manifests, Raon-1 Mini/Nano contracts, 1M-context MoE and Ricursive contracts, and optional multi-token prediction drafter alignment (`validateMTPDrafterCompatibility`).
3. **`orvlet opera check` and `orvlet council sandbox-profile` (`#3365`):** Asynchronous CLI adapters (`apps/orvlet-cli/packages/cli/src/opera-council-command.ts`) running `<1 ms` in-loop candidate diff/action verification (`evaluateOperaGate`) with outbound secret redaction, and generating deterministic default-deny/network-deny/secret-deny macOS Seatbelt (`.sb`) council profiles (`buildSeatbeltCouncilProfile`) with optional atomic file output.

## Ownership and Layer Boundaries

- **Single domain owners in `@orvlet/shared`:** All Swift availability lexing (`auditMacOSFloor`), MSL `LibraryLoad` resource accounting (`auditMetalLibraryLoadSafety`), model family registries and UMA/quantization admission planners (`llm-vlm-and-cv-family-registries`, `audio-sts-and-video-pipeline-registries`, `chatv2p3-and-sub4bit-manifests`, `raon1-mini-and-nano-contracts`, `apex-edge0-ripple-and-webclick-grounding`, `tensorfold-msl-guard-and-mlx-swift-sync`), Opera gate verification (`evaluateOperaGate`), Seatbelt profile construction (`buildSeatbeltCouncilProfile`), and secret redaction (`redactSecretTextWithCount`) remain owned solely by their `@orvlet/shared/...` subpath modules. The CLI introduces no duplicate policy state or parallel validator.
- **Zero-runtime light-command dispatch (`mcp-serve/invocation.ts` and `light-commands.ts`):**
  - `isDoctorNativeAuditInvocation(argv)` matches only `doctor macos-floor` and `doctor msl-audit` (after optional `--cwd`), preserving `orvlet doctor`, `orvlet doctor --json`, `orvlet doctor --storage`, and `orvlet doctor --analyse` on their existing runtime paths.
  - `model inspect-manifest` (and `model --help`), `opera`, and `council` dispatch through `isLightCommandInvocation` and `runLightCommand`, bypassing agent runtime startup, provider provisioning, session storage, Electron, and GPU/Metal execution.
  - All filesystem I/O in `apps/orvlet-cli/packages/cli/src/` uses `node:fs/promises` exclusively; zero synchronous filesystem calls are permitted.

## Command Contracts and Failure Semantics

### 1. `orvlet doctor macos-floor` and `orvlet doctor msl-audit` (`doctor-native-audit-command.ts`)

```text
orvlet doctor macos-floor [--repo <dir>] [--strict-floor <15|26|27>] [--json] [--cwd <dir>]
orvlet doctor msl-audit [paths...] [--reservations <json>] [--json] [--cwd <dir>]
```

- **`doctor macos-floor`:**
  - Discovers all `Package.swift` manifests under `<repo>/packages/desktop/native/` asynchronously (excluding `.build`, `node_modules`, `.git`, `target`, and symbolic links), partitioning nested Swift packages (such as `Examples/*/Package.swift`) to their nearest owning `Package.swift`.
  - Evaluates each package with `auditMacOSFloor`, reporting per-package `floor`, `targets` (`15`, `26`, `27`), `unguarded` API findings, `review` lines, and aggregate pass/blocker counts in deterministic path order.
  - **Exit codes:** `0` when the scan succeeds (and when `--strict-floor` is either omitted or has zero `blocked` packages at that target), `1` when `--strict-floor 15|26|27` has one or more `blocked` packages, `2` on invalid CLI flags, unsupported `--strict-floor`, or a missing repository/`packages/desktop/native` directory.
- **`doctor msl-audit`:**
  - Scans explicit `.metal` files or recursively discovers `.metal` files under given directories (defaulting to `packages/desktop/native` relative to `--cwd`), evaluating each shader translation unit with `auditMetalLibraryLoadSafety`.
  - Reports `scannedFileCount`, `entrypointCount`, per-file kernel lists, and any macOS 27 `LibraryLoad` duplicate threadgroup-size, unbound reservation, `>32 KiB` threadgroup memory, or unsupported translation-unit findings.
  - **Exit codes:** `0` when all scanned shaders are clean (`safe === true`), `1` when one or more shader safety findings are detected, `2` on invalid flags, malformed `--reservations` JSON, non-`.metal` file arguments, or missing paths.

### 2. `orvlet model inspect-manifest` (`model-manifest-command.ts`)

```text
orvlet model inspect-manifest <path> [--uma-gb <n>] [--mtp-drafter <path>] [--json] [--cwd <dir>]
```

- **Input resolution:** Accepts either a JSON manifest file or a model directory containing `config.json` (plus optional sibling `model.safetensors.index.json`, `jang_config.json`, or `dflash_config.json`).
- **Fail-closed contract evaluation:** Routes the parsed manifest to the matching Wave A3/A4 pure-CPU contract(s):
  - `admitErnie`, `planSub4Bit`, and `planJangBundle` (`@orvlet/shared/wave-a3/chatv2p3-and-sub4bit-manifests`).
  - `validateRaon1MiniManifest` and `planRaon1NanoMacAdmission` (`@orvlet/shared/wave-a4/raon1-mini-and-nano-contracts`).
  - `validateRicursiveManifest`, `planOneMillionContextMoEResidency`, `validateMacaqMxfp4Manifest`, and `evaluateMixedPackAndRcoAdmission` (`@orvlet/shared/wave-a4/apex-edge0-ripple-and-webclick-grounding`).
  - `admitSyncManifest` and, whenever `--mtp-drafter <path>` is passed, `validateMTPDrafterCompatibility` (`@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync`).
  - `admitLLM`, `admitVLM`, and `admitBackbone` (`@orvlet/shared/wave-a4/llm-vlm-and-cv-family-registries`), plus `admitAudio` and `planVideo` (`@orvlet/shared/wave-a4/audio-sts-and-video-pipeline-registries`).
  - Enforces `--uma-gb <n>` residency ceilings when supplied, and rejects unrecognized or incomplete manifests fail-closed.
- **Exit codes:** `0` if admitted (including compatible MTP drafter when `--mtp-drafter` is supplied), `1` if fail-closed rejected or incompatible, `2` on invalid CLI arguments, non-positive `--uma-gb`, or unreadable/non-JSON manifest paths.

### 3. `orvlet opera check` and `orvlet council sandbox-profile` (`opera-council-command.ts`)

```text
orvlet opera check --diff-file <path> [--workspace <dir>] [--budget-ms <n>] [--json] [--cwd <dir>]
orvlet council sandbox-profile --workspace <dir> [--out <path>] [--allow-read <dir>]... [--seat-id <id>] [--json] [--cwd <dir>]
```

- **`opera check`:**
  - Reads either a JSON `OperaGateRequest` action/diff specification or a unified Git diff/patch file asynchronously, normalizes `--workspace` (defaulting to `--cwd`) and optional `--budget-ms`, and evaluates `evaluateOperaGate`.
  - Redacts credential patterns and inline secret assignments via `redactSecretTextWithCount` before emitting text or `--json` output so detected secrets never leak to `stdout` or `stderr`.
  - **Exit codes:** `0` on gate pass, `1` on gate rejection (`secret_leak`, `path_escape`, `symlink_escape`, `secret_path`, `protected_tamper` / `protected_test_tamper`, `scope_exceeded`, `budget_exceeded`), `2` on invalid CLI flags, unreadable/malformed input, or `invalid_input`.
- **`council sandbox-profile`:**
  - Validates that `--workspace <dir>` resolves to an existing directory free of traversal or SBPL injection characters, builds a deterministic read-only, network-deny, secret-deny macOS Seatbelt (`.sb`) profile via `buildSeatbeltCouncilProfile`, and either prints it or writes `--out <path>` atomically via temporary-file rename.
  - **Exit codes:** `0` when generated/written, `2` on missing/non-directory/unsafe `--workspace`, unsafe `--allow-read` path, or invalid CLI flags.

## Verification Boundary

- **Executed (pure CPU):** Unit and real spawned `node dist/orvlet.cjs` subprocess tests in `apps/orvlet-cli/packages/cli/test/council-r5-seat2-cli.test.ts` (plus regression suite `council-r2-seat3-cli.test.ts`), `pnpm --dir apps/orvlet-cli/packages/cli run typecheck`, `build`, `lint`, `node scripts/architecture/architecture-check.mjs check --changed`, and `pnpm run spec:lint`.
- **Not run in this pure-CPU pass:** Electron/Chromium app launches, Metal/MLX/CoreML/MPS runtime execution, `sandbox-exec` kernel invocation, and `swift test`.
