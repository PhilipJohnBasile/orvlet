# Highlight cache, worker fallback and streamed tail (row 2111)

- `shikiHighlighter.ts` caches tokenized code in `BoundedLru` (`highlightCache.ts`): at most 256
  entries and 4,000,000 characters of highlighted code, least recently used first (it was unbounded).
- `createHighlightDispatcher(worker, inThread)` tries the worker and, after the first worker failure
  (missing worker, thrown error, WASM failure), uses the in-thread highlighter for every request.
- `splitStreamedHighlight` keeps the last highlighted complete lines and shows the newly streamed tail as plain text.

## Chat code fences
Chat fences render through `HighlightedFence` (`components/ai-elements/highlighted-fence.tsx`, enabled by the
`workerHighlight` prop that `MessageMarkdownCode` sets; fences with line numbers, focus ranges or marked lines keep
`CodeViewer`). Tokens come from `highlightCode`, so the highlight worker, the in-thread fallback and the
256-entry/4M-character LRU all apply. Highlighting is debounced (120 ms) while a fence streams; the last
highlighted complete lines stay and the newly streamed tail shows as plain text (`splitStreamedHighlight`) until the
whole fence is highlighted. Fences over 200,000 characters stay plain.

## Worker
`shikiCoreLanguages.ts` owns the curated grammar loaders, aliases and preview theme loaders for
chat fences and lightweight previews. The worker and its in-thread fallback use Shiki core with
the forgiving JavaScript regex engine and load the requested grammar, its embedded languages
and the active theme on demand. All selectable preview themes and the three CSS-variable Orvlet
themes are supported. Plain text, logs and unknown fence labels render immediately as text.
An unrecognized saved preview theme uses the default GitHub theme for the current appearance.
The renderer keeps the token cache and dispatch order. The diff viewer and its separate worker
pool continue to use Oniguruma WASM for large diffs. Installed editor grammars retain their own
tokenizer. This changes packaged assets and requires no migration of preferences or editor data.

`highlight.worker.ts` tokenizes with Shiki off the main thread using Shiki's **JavaScript regex engine**
(`createJavaScriptRegexEngine`, row 2837): no Oniguruma WebAssembly fetch or instance in the worker.
The JavaScript engine tokenizes an ordinary file more slowly than the WASM engine, but the work stays in
the worker, so the main thread's frame time is what governs scrolling. `highlightWorkerClient.ts` times
requests out (8 s) and rejects on a worker error; `shikiHighlighter.ts` dispatches worker-first and falls
back in-thread for good after the first failure.

## Desktop production assets

Vite builds each worker independently. The desktop renderer emits an ES module entry for each
of the 64 curated grammars and ten packaged themes. The highlight worker imports these entries
relative to its own URL. The in-thread fallback imports the same data and loads its engine on
first use. The three Orvlet themes are generated locally from CSS variables. A Metal fence uses
the C++ grammar. The third-party diff and Markdown libraries retain their own language catalogs.

The desktop build enables tree shaking for the highlight worker. Other worker builds preserve
side-effect-only entry imports, including the diff and MapLibre worker message listeners.
After a production renderer build, run the worker regression from `packages/ui` with
`ORVLET_TEST_RENDERER_ASSETS=../desktop/out/renderer/assets node --import tsx --test test/shiki-slim-pipeline.test.ts`.
It exercises the emitted highlight worker and initializes the emitted WASM diff worker in Node
worker threads. The highlight worker entry must be smaller than 1,500,000 bytes.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/highlightCache.row2111.test.ts test/highlightedFence.row2111.test.tsx test/highlightWorkerEngine.row2837.test.ts` (8 pass)
- Real Electron: `tests/fixtures/highlight-fence-real-app.row2111.mjs`: a streamed TypeScript fence rendered with 5 token colours, a `highlight.worker` Web Worker was present, and the fence highlighted again after relaunch.
- Row 2837: `tests/fixtures/highlight-worker-frames.row2837.mjs` streams a 14-fence reply and scrolls the 4,694 px message container. In-thread fallback: scroll p95 8.6 ms, 0 frames over 50 ms, 2 long tasks (91 ms each) while streaming; worker with the JavaScript engine: scroll p95 8.4 ms, 0 frames over 50 ms, 1 long task (56 ms) while streaming. The worker fetched no Oniguruma/WASM asset. Numbers in `docs/parity-workstreams/receipts/w68-20261030/2837/electron-report.json`.

## Not run
- Forcing a worker or WASM failure in the app (the fallback is covered by the dispatcher tests). Code opened in the file viewer and diffs still use `@pierre/diffs`.
