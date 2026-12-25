---
id: council-r6-seat3-real-msl-shader-parser
type: module-design
status: active
title: Round-6 Real Metal Shading Language Preprocessor, Lexer, and LibraryLoad Safety Parser
references:
  - standalone-desktop
  - council-r4-wave-a4-model-registries-msl-and-mlx-swift
  - council-r5-track3-native-shader-and-worktree-hardening
tags:
  - council-r6
  - pure-cpu
  - metal
  - msl
  - shader-audit
---

# Round-6 Real Metal Shading Language Preprocessor, Lexer, and LibraryLoad Safety Parser

## Purpose and Scope (#3399)

Round-4 introduced `auditMetalLibraryLoadSafety` in `@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync` with a bounded literal-only grammar, and Round-5 (`scripts/audit-metal-shaders.mjs`) inventoried the 140 native `.metal` translation units (`297` explicit lexical entrypoint declarations) in `orvlet-engine/.build`, observing `0` validated kernels because `95` files halted on backslash line splices and `45` halted on preprocessor directives, C++ templates, helper definitions, or macro instantiations.

Round-6 upgrades the static CPU-only Metal Shading Language (MSL) guard so real MLX and `ggml-metal` translation units are preprocessed, lexed, parsed, and audited per kernel entrypoint without invoking `xcrun metal`, MLX, CoreML, MPS, `swift test`, or any GPU API.

## Ownership and Module Boundaries

- **Single domain owner (`@orvlet/shared`):**
  - `packages/shared/src/wave-a4/msl-preprocessor-and-lexer.ts` owns pure-CPU physical line-splice normalization with 1-based physical line-number mapping, comment and string/character literal lexing, preprocessor directive handling and conditional branch-scope tracking, object-like and function-like macro expansion, C++ `template <...>` and `instantiate_kernel(...)` / `template [[host_name(...)]]` resolution, and per-kernel threadgroup attribute and memory accounting.
  - `packages/shared/src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.ts` owns the public `auditMetalLibraryLoadSafety` and structured `auditMetalTranslationUnit` entrypoints, delegating lexical, preprocessing, and per-kernel resource checks to `msl-preprocessor-and-lexer.ts` with zero duplicate state or parallel grammar.
- **CLI adapter (`scripts/audit-metal-shaders.mjs`):**
  - Asynchronously discovers `.metal` sources and optional in-tree `.h`/`.cuh`/`.metal` include targets inside the requested native root, invokes the shared domain validator, and emits JSON or Markdown reports with physical line-level diagnostics and separate counts for explicit entrypoints, instantiated/validated kernels, clean files, and flagged files.
- **Pure domain constraint:** Neither file in `packages/shared/src/wave-a4/` performs filesystem I/O, child-process execution, synchronous I/O, or asynchronous world access. Optional header resolution is injected via a pure synchronous lookup callback supplied by the caller when available.

## Preprocessor, Lexer, and Parser Invariants

1. **Physical line-splice mapping:** Backslash-newline sequences (`\\\r?\n`) are spliced before directive splitting and tokenization while maintaining an offset-to-physical-line map so every token, kernel declaration, attribute, threadgroup allocation, and diagnostic retains its exact 1-based physical line number.
2. **Comments and literals:** Single-line (`//...`) and block (`/* ... */`) comments are stripped with physical line preservation; unterminated block comments and unterminated string or character literals fail closed at their starting physical line. Adjacent string literals are concatenated after macro stringification (`#param`) so composite `[[host_name("prefix_" #name)]]` attributes resolve to exact kernel names.
3. **Preprocessor directives and branch scopes:**
   - `#include`, `#import`, `#pragma`, `#define`, `#undef`, `#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`, `#warning`, and `#error` are parsed without crashing. Unmatched `#elif`/`#else`/`#endif` or unclosed `#if` blocks fail closed.
   - Standard MSL language macros (`__METAL__`, `__cplusplus`, `__METAL_VERSION__`) are predefined. Known constant conditions prune dead arms (`#if 0`, `#ifndef __cplusplus`), while unknown external build flags assign each `#if`/`#elif`/`#else` arm a distinct `(forkId, arm)` branch coordinate.
   - Two items coexist on the same compilation path unless they share a `forkId` with differing `arm` indices. Threadgroup-size attributes (`[[max_total_threads_per_threadgroup(...)]]`, `[[required_threads_per_threadgroup(...)]]`, `[[reqd_work_group_size(...)]]`, `[[threadgroup_size(...)]]`), `[[threadgroup(N)]]` buffer slots, and kernel host names inside mutually exclusive `#if`/`#else` arms do not collide, whereas duplicates on compatible branches fail closed.
4. **Kernels, C++ templates, and macro instantiations:**
   - Parses `kernel void`, `[[kernel]] void`, and combined attribute lists (`[[kernel, max_total_threads_per_threadgroup(...)]] void`), with optional `template <...>` headers.
   - Resolves `instantiate_kernel("name", fn, ...)` and `template [[host_name("name")]] ... fn<...>;` instantiations against in-scope template definitions (binding concrete type and integer arguments when auditing the instantiated body), and fails closed if an instantiated template body cannot be resolved.
5. **Threadgroup memory accounting (`32,768`-byte limit):**
   - Sums aligned `reservations[N]` bytes for `[[threadgroup(N)]]` kernel arguments and statically resolvable `threadgroup <type> <name>[<extents>]` allocations inside kernel bodies (taking the worst-case maximum across mutually exclusive conditional arms and summing across compatible scopes), failing closed whenever total threadgroup storage exceeds `32,768` bytes or a `[[threadgroup(N)]]` parameter lacks a positive host reservation size.
   - Distinguishes register-resident pointers to threadgroup memory (`threadgroup T* alias = base + offset;`) from threadgroup-resident scalar, vector, matrix, or pointer-array allocations (`threadgroup T buf[N];`, `threadgroup T* ptrs[N];`), rejects `typedef threadgroup` opaque aliases, and reports unresolved dynamic, function-constant, or template-dependent threadgroup allocations distinctly with line precision without aborting subsequent kernels in the file.

## Backward Compatibility Boundary

- `auditMetalLibraryLoadSafety(source, reservations)` preserves its `{ safe: boolean, kernels: string[], errors: string[] }` return shape and every Round-4 assertion (`council-r4-seat2-wave-a4b.test.ts`), including rejecting headerless snippets that define unreferenced standalone macros (`#define SZ 1\nkernel void k() {}`), kernel forward prototypes without bodies, `typedef threadgroup` aliases, unknown non-template element layouts, missing `[[threadgroup(N)]]` host reservations, duplicate attributes/slots/entrypoints, and `> 32,768`-byte allocations.
- Translation units that contain zero kernel entrypoints and physical line splices report `"Unsupported line splice"` at the physical line of the first splice, preserving Round-5 CLI diagnostic compatibility (`council-r5-seat3-shader-and-hygiene.test.ts`) while allowing all kernel-bearing translation units to splice physical continuation lines freely.
- Acceptance here covers pure-CPU static source and resource validation; Metal compiler acceptance and GPU runtime execution remain separate hardware gates.

## Recorded Corpus Results

Scanning the 140 native `.metal` files (`297` explicit lexical entrypoint declarations) in `packages/desktop/native` via `scripts/audit-metal-shaders.mjs` validates `17,523` kernel entrypoints and template instantiations across `68` clean files and `72` flagged files (`217` line-level findings: `2` static `> 32 KiB` threadgroup overflows in `steel_attention.metal` `float32` `bq=32, bk=16, bd=192, bv=192, wm=4, wn=1` at `40,448` bytes, `126` missing host `[[threadgroup(N)]]` reservation sizes, `89` dynamic/template-dependent `threadgroup` allocations, and `0` line-splice or unsupported-translation-unit stops).
