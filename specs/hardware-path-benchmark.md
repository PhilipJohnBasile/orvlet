# Hardware-path benchmark (rows 2833-2837)

`scripts/bench-hardware-paths.mts` times the paths the "closer to the metal" rows replace, with the shipped code:
agent Grep (`searchTextWithRipgrep`, ripgrep compiled to WASM) with native `rg` as a reference, image compression
(`prepareJimpImageForModel`) and uniform background removal (`removeUniformBackground`) in the CLI adapters, the knowledge
cosine scoring loop (`cosineSimilarity`, top 10 over 10,000 and 100,000 vectors of width 768), and Shiki tokenization of
4,862 lines of real source (Oniguruma WASM engine as shipped, and the JavaScript regex engine).

Run: `pnpm exec tsx scripts/bench-hardware-paths.mts --out <file.json> [--repo dir] [--runs N] [--only grep,image,background,vector,highlight]`.
Each case runs one warm-up and N timed runs and reports min, median and max milliseconds with the machine and load average.
Inputs are generated deterministically, except the search corpus (a real repo; the default is the working directory) and the
highlighted files. Vectors are random, unit-width stand-ins for a knowledge base, so they time the scoring loop and not an
embedding model. Compare runs on a quiet machine; the load average is recorded because it moves the numbers.

Baseline: `docs/parity-workstreams/receipts/n5-20261031/2833/baseline.json`.
