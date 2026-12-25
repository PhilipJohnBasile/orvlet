# NaturalLanguage zero-VRAM semantic & language fallback

Orvlet provides an offline, zero-VRAM Apple `NaturalLanguage` helper (`orvlet-natural-language`, built from `packages/desktop/native/natural-language/`) so local semantic search and automatic language detection work on macOS with no model downloads, no MLX/GGUF embedding model loaded, and no network access.

## Native helper (`packages/desktop/native/natural-language/`)

- **Executable**: Built on macOS (arm64/x86_64, deployment target `macOS 14.0+`) via `packages/desktop/scripts/build-natural-language-helper.mjs` (`pnpm --filter @orvlet/desktop prepare:natural-language`) into `packages/desktop/resources/natural-language/orvlet-natural-language`.
- **Privacy & offline boundary**: Runs in a persistent local child process over stdin/stdout newline-delimited JSON. Never touches `~/.orvlet`, never opens sockets or downloads assets, and never logs document/query text or vectors.

### Stdio JSON-line protocol (`protocol: 1`)

Each request on stdin has `{ "id": string, "method": string, "params"?: object }`; each response on stdout has `{ "id": string, "ok": true, "result": object }` or `{ "id": string, "ok": false, "error": { "code": string, "message": string } }`.

- `status`: Reports protocol version (`1`), supported `NLEmbedding.sentenceEmbedding(for:)` languages on this Mac (`supportedLanguages`), and their vector dimensions (`sentenceEmbeddingDimensions`).
- `detectLanguage` (`{ text, maxHypotheses? }`): Uses `NLLanguageRecognizer` to return `{ language: string | null, confidence: number, hypotheses: Record<string, number> }` with the dominant BCP-47/ISO language tag (or `null` when undetermined).
- `embed` (`{ texts: string[], language?: string }`): Computes sentence vectors for 1–64 texts via cached `NLEmbedding.sentenceEmbedding(for:)`. When `language` is omitted or `"auto"`, detects a single dominant language across the batch (falling back to `"en"` when unavailable for sentence embeddings so all vectors in a batch share one embedding space and dimensionality). Returns `{ model: string, language: string, dimensions: number, vectors: (number[] | null)[] }` with L2-normalized vectors.
- `similarity` (`{ query: string, candidates: string[], language?: string }`): Computes cosine similarities between `query` (or `NLEmbedding.vector` dot product) and each candidate in `[ -1, 1 ]` using L2-normalized sentence vectors.

## Fallback path

- **Main / services client**: `@orvlet/services/node` exposes `createNaturalLanguageHelperClient(...)` (resolved via `ORVLET_NATURAL_LANGUAGE_HELPER_PATH` or bundled resources, spawning lazily with an idle shutdown timeout and degrading cleanly to unavailable when missing or on non-macOS hosts).
- **Local file search document/transcript fallback**: When `localFileSearchService` runs on macOS without a configured CLIP/MLX/GGUF embedding model (`meaning` unavailable) and a `textMeaningFallback` port is provided (wired in the desktop Local Host), document text and spoken transcript segments use Apple `NLEmbedding` vectors (`apple-nlembedding-<lang>-v1`) for meaning search—zero downloads and zero VRAM—while keeping image/frame CLIP unavailable messages clear when no multimodal CLIP model is chosen.

## Verification

- Swift unit tests (`packages/desktop/native/natural-language/protocol-tests.swift`): request parsing, bounds checking, `NLLanguageRecognizer` detection across multiple languages, `NLEmbedding` L2-normalized vector generation, and semantic similarity ranking.
- Node integration test (`tests/natural-language-fallback.test.ts`): built binary stdio round-trip (`status`, `detectLanguage`, `embed`, `similarity`), graceful fallback when helper missing, and `localFileSearchService` semantic document search fallback without an MLX/CLIP/GGUF model.

## Mixed media result notice

The local file search results display a fallback reason even when meaning search contributed results, so users can see when NaturalLanguage matched documents and transcripts and image or video meaning search requires CLIP.
