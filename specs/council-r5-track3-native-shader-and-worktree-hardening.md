---
id: council-r5-track3-native-shader-and-worktree-hardening
type: module-design
status: active
title: Round-5 Native Shader and Worktree Hardening
references: [standalone-desktop, council-r3-native-macos-floor-and-rust-retrieval, council-r4-wave-a4-model-registries-msl-and-mlx-swift]
tags: [council-r5, pure-cpu, macos-deployment-floor, metal]
---

# Round-5 native shader and worktree hardening

## Shader source audit (#3399)

The repository CLI recursively reads native `.metal` files in sorted repository-relative path order. The shared public `auditMetalLibraryLoadSafety` function owns lexical and reservation validation. JSON and Markdown expose file and entrypoint counts and diagnostics. Missing source or an invalid invocation fails with a nonzero exit status. Findings describe static source coverage. No shader compiler or device is invoked.

## Speech availability and package floors (#3361)

The native engine owns local recognizer selection and result processing. Transcription and timed-word extraction fail with descriptive errors on macOS versions before 26, before invoking the corresponding Speech API. macOS 26 and later follow the existing authorization, recognition, and alignment paths. Pure alignment of already extracted words remains independent of Speech availability.

Keep the engine deployment floor. Model Vault and SSH Secure Enclave individually qualify for a macOS 15 manifest only after a successful CPU-only Swift build of the lowered package. Static floor results and host compilation do not establish older-OS runtime qualification.

## Worktree inventory (#3366)

Git owns worktree registration, refs, and indexes. The repository CLI uses asynchronous read-only Git queries with optional index writes disabled. Resolve local main once, then report each secondary worktree's registered HEAD, branch, ancestry, and tracked status. Report unavailable observations explicitly. Status excludes untracked and ignored data, so the inventory is evidence for owner review only. Review commands are read-only and no lifecycle action is executed.

## Verification

Run both new CLIs, the deployment-floor audit, focused shared tests, TypeScript, lint, architecture, and spec checks. Keep dated snapshots of observed shader and worktree results.

## Recorded results

The deployment-floor audit scanned 717 source files across eight packages. Unguarded engine Speech sites fell from 10 to 0, and guarded engine sites rose from 6 to 16. The repository-wide unguarded count fell from 15 to 5. Both helper packages built successfully with Swift 6.4 on macOS arm64 at the lowered deployment targets. Static package passes rose from 4 to 6 at both macOS 15 and 26 and stayed at 8 for macOS 27. The engine still declares macOS 27 and has five unresolved syntax-review sites.

The worktree had no shader sources. The shader CLI accepts an explicit native root so it can inspect an existing build tree while keeping the default checkout-local. The primary checkout's existing build tree supplied 140 files. The dated shader audit records the lexical count and the shared validator's coverage limits. Run the real-corpus test with `ORVLET_SHADER_AUDIT_ROOT` set to the populated native directory. A clean checkout can run the independent fixture test without creating a native build tree.
