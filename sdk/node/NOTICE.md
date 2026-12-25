Orvlet
Copyright 2026 The Orvlet contributors

This product is derived from ZCode, which is licensed under the Apache License,
Version 2.0, and carries the following copyright notice:

    Copyright 2026 Z.AI Co., Ltd

Orvlet is a modified version of that work. Files have been changed, added and
removed, including the removal of ZCode's hosted-service integrations. Orvlet is
an independent project; it is not affiliated with or endorsed by Z.AI Co., Ltd.

Orvlet is licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).

Third-party components keep their own copyright and license notices, collected in
[THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md).

The Orvlet Engine (`packages/desktop/native/orvlet-engine`, specs/orvlet-engine.md) includes
Swift and C++ source code authored by Philip John Basile (Copyright 2026 Philip John Basile,
originally written for an earlier project of his) and contributed directly to Orvlet under
the Apache License, Version 2.0; each such file keeps its copyright line and notes where Orvlet
modified it. The engine
links MLX, mlx-swift, mlx-swift-lm, swift-transformers, Argmax's TTSKit (argmax-oss-swift, MIT, with
code derived from swift-transformers under Apache-2.0) and their Swift package dependencies, and
llama.cpp with its vendored libraries (MIT, Apache-2.0, BSD-2-Clause and public-domain terms). Their
notices are recorded in [third-party/orvlet-engine/sources.json](../../third-party/orvlet-engine/sources.json)
and shipped as THIRD-PARTY-NOTICES.txt next to the engine executable.

The Engine's recipe requantization (`EngineMLXRecipeQuantizer.swift`,
specs/orvlet-engine-recipe-requantization-row-1712.md) follows the method of two unpublished
requantization toolkits and hy3-demolition-mlx, the solely authored work of Philip John Basile, who
authorized their reuse in Orvlet under the Apache License, Version 2.0 on 2026-10-24. The engine
also carries two upstream MLX fixes (ml-explore/mlx pull requests 3922 and 4453, MIT, Copyright Apple
Inc.) as reviewed patches to its pinned mlx-swift checkout.

The structured-pruning worker (`packages/desktop/native/train-worker/orvlet_pruning_row1561.py`,
routed-expert REAP pruning, row 1709) contains code ported from hy3-demolition-mlx, Copyright (c)
2026 Philip John Basile, MIT License, the owner's own work, reused in Orvlet under the Apache
License, Version 2.0 with its author's authorization of 2026-10-24; the ported section keeps that
copyright line.

For how Orvlet handles your data, permissions and network access, see
[docs/safety-and-permissions.md](../../docs/safety-and-permissions.md) and
[specs/standalone-desktop.md](../../specs/standalone-desktop.md). The English translation of
the feature notice that accompanied the upstream source is kept for reference in
[docs/archive/upstream-notice.md](../../docs/archive/upstream-notice.md).

## Circuit breaker (row 2359)

`apps/orvlet-cli/packages/core/src/runtime/methods/model-circuit-breaker.ts` is a TypeScript port of
`router/circuit.py` from the owner's sole-authored racecontrol repository (MIT as published; relicensed
Apache-2.0 for Orvlet by the owner, 2026-10-31). Copyright Philip John Basile.

## Engine-tooling ideas and ports (rows 2656, 2659, 2662 and following)

Settings reporting, the paired-matrix gate and the idea registry follow designs from an
earlier engine project by the same author.
That project is MIT licensed, Copyright (c) 2026 Philip John Basile, and is itself derived from
[JustVugg/colibri](https://github.com/JustVugg/colibri) (Apache License 2.0, Copyright 2026 Vincenzo Fornaro). Orvlet's versions are new TypeScript and Swift code; the MIT notice is
kept here for any code ported from it later.

`scripts/native/expert-read-bench.c` is derived from that project's `iobench.c` (MIT, Copyright (c) 2026
Philip John Basile, itself derived from JustVugg/colibri, Apache-2.0, Copyright 2026 Vincenzo Fornaro): pthreads instead of OpenMP, JSON output,
mandatory page-cache bypass.

`scripts/lib/row-huffman.mjs` (row 2655) follows the design of that project's `codec_row_huff.h` (MIT, Copyright (c)
2026 Philip John Basile, derived from JustVugg/colibri, Apache-2.0, Copyright 2026 Vincenzo Fornaro): canonical Huffman over 16 nibble symbols with
bit-reversed codes and a lookup-table decode; Orvlet's version is new JavaScript with per-tensor codes and row
offsets (specs/row-huffman-experts.md). `scripts/injected-delay-causal-check.mjs` (row 2663) takes only the
experimental design of that project's preregistered delay study; no code was copied.

## Graph memory and working method (rows 2967, 2970 and the graph memory core)

`packages/shared/src/graph-memory.ts`, `graph-memory-ingest.ts`, `graph-memory-evals.ts`, `failure-mode-evals.ts` and
`failure-mode-scenarios.ts` port by design from an earlier project by the same author (MIT, Copyright (c) 2026
Philip John Basile): its graph memory modules, their evaluations and its failure-mode catalog. Orvlet's versions are new TypeScript; the Python and SQLite
code was not copied. The MIT notice is kept for any code ported later.

- Judgment packs (`packages/shared/src/judgment-packs.ts`) are converted from an earlier project by the same author (MIT, owner-authored).
