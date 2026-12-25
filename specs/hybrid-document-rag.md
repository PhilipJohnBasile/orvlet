# Hybrid Document RAG, Scoped Collection MCP, Verifiable Page Citations, and Offline ZIM Archives

## Goal

Extend Orvlet's local-first Knowledge Collections (`specs/knowledge-collections.md`) with three deterministic, strictly offline capabilities (ledger row `#3278`):

1. **Per-collection scoped RAG MCP server mode**: opt-in isolation per Knowledge Collection (`exposeAsScopedMcp`) served through `orvlet mcp serve --collection <collectionId>`, exposing strictly `search_collection` and `read_collection_passage` bound to that single collection with untrusted-content wrapping.
2. **Verifiable PDF and slide page citations**: deterministic chunk anchor metadata (`pageNumber`, `slideNumber`, `charStart`, `charEnd`, `byteStart`, `byteEnd`, `contentSha256`) persisted at index time, plus a deterministic citation verifier and UI verification badge that distinguishes `verified`, `unverified_page_claim`, and `mismatch` without contacting a model or network.
3. **Offline local `.zim` archive source**: a read-only pure-Node binary reader for OpenZIM v5/v6 archives on local disk (`O_NOFOLLOW`, bounded reads, zero network egress) that extracts readable articles into Knowledge Collection indexing.

All three capabilities preserve Orvlet's local-first boundaries (`specs/standalone-desktop.md`): zero network egress, zero fabricated authentication, secret-file and hard-link exclusions preserved, and all retrieved passages treated as untrusted data.

## Ownership and architecture

```text
User / Settings -> IKnowledgeService (Local Host, single owner of collections & indexes)
  |-- collections-v1.json (exposeAsScopedMcp opt-in per collection)
  |-- knowledgeIndexer.ts -> verifiablePageCitations.ts (chunk anchors: page/slide/char/byte/sha256)
  |                       -> zimArchiveReader.ts (read-only O_NOFOLLOW local .zim extraction)
  `-- indexes/<collectionId>.json (atomic completed index snapshot)

External MCP client -> stdio -> `orvlet mcp serve --collection <collectionId>`
  `-- collection-rag-mcp.ts (strict single-collection isolation, read-only index access)
        |-- search_collection (BM25 over bound collection only, wrapped untrusted)
        `-- read_collection_passage (indexed passage of bound collection only, wrapped untrusted)

Assistant answer + indexed chunks -> verifyPageSlideCitation / verifyAssistantPageCitations
  `-- CitationVerificationBadge.tsx (UI status: verified | unverified_page_claim | mismatch)
```

- **Shared contracts (`packages/shared/src/knowledge-rag-mcp.ts`)**: pure, browser-safe Zod schemas and types for scoped RAG MCP inputs/outputs, chunk anchor metadata, citation verification verdicts, and copyable MCP client configuration snippets.
- **Services (`packages/services/src/knowledge/`)**:
  - `verifiablePageCitations.ts`: deterministic span anchor calculation (`charStart`/`charEnd`, `byteStart`/`byteEnd`, `contentSha256`), PowerPoint slide splitting (`## Slide N`), assistant citation claim extraction, and verification against indexed chunks.
  - `zimArchiveReader.ts`: pure-Node async OpenZIM v5/v6 binary parser using `O_NOFOLLOW` and `fstat` bounds, supporting uncompressed, zlib and native Zstandard clusters and returning a bounded error on unsupported compression codecs.
  - `scopedCollectionRag.ts`: read-only single-collection query and passage reader enforcing `exposeAsScopedMcp === true`, secret-file exclusion, and strict collection-id isolation.
- **CLI MCP Server (`apps/orvlet-cli/packages/cli/src/mcp-serve/collection-rag-mcp.ts`)**: dedicated stdio MCP server activated by `orvlet mcp serve --collection <collectionId> [--knowledge-dir <dir>]`. Exposes strictly `search_collection` and `read_collection_passage`, never exposes general Orvlet task/workspace/secret tools, and refuses any cross-collection access.
- **Host RPC (`IKnowledgeService.verifyCitations`)**: deterministically evaluates page/slide citations inside supplied answer text against a single collection's completed index (`verifyAssistantPageCitations`), read-only and strictly offline (zero model or network calls).
- **UI (`packages/ui/src/knowledge/CitationVerificationBadge.tsx`, `packages/ui/src/settings/knowledge/KnowledgeCollectionCard.tsx`, and `packages/ui/src/settings/knowledge/KnowledgeChunkInspector.tsx`)**: opt-in **Expose as scoped RAG MCP** switch per collection, plus a **Verify citations** view inside `KnowledgeChunkInspector` rendering `CitationVerificationList` / `CitationVerificationBadge` for PDF/slide page claims.

## Per-collection scoped RAG MCP server mode

- **Opt-in toggle**: each Knowledge Collection stores an optional `exposeAsScopedMcp?: boolean` (absent means `false`, off by default). Existing `collections-v1.json` files remain valid without migration.
- **CLI entrypoint**: `orvlet mcp serve --collection <collectionId> [--knowledge-dir <dir>]` validates `<collectionId>` against `^kc_[A-Za-z0-9-]{8,64}$` and creates an isolated MCP server bound to that single collection.
- **Exposed tools (strictly two, both `readOnlyHint: true`)**:
  - `search_collection`: `{ query (1..500), limit? (1..20, default 6), collection_id? }`. Searches only the bound collection's completed index using Orvlet's BM25 keyword ranking.
  - `read_collection_passage`: `{ path, chunk_ordinal?, page_number?, slide_number?, collection_id? }`. Reads one indexed passage (or matching page/slide passages, capped at 8,000 characters) strictly from the bound collection's completed index. Never performs arbitrary filesystem reads.
- **Isolation invariants**:
  - Passing an optional `collection_id` that differs from the bound `collectionId` is refused immediately with `isError: true`.
  - If the bound collection does not exist or has `exposeAsScopedMcp !== true`, every tool call fails closed with `isError: true` and returns zero passages.
  - Any path matching `isSecretFilePath` or absent from the bound collection's completed index is refused.
- **Untrusted content**: every text response from `search_collection` and `read_collection_passage` is wrapped with `wrapUntrustedText` and `UNTRUSTED_KNOWLEDGE_CONTENT_REMINDER`, and every string field in `structuredContent` is neutralized with `neutralizeUntrustedWebText`.

## Verifiable PDF and slide page citations

- **Anchor persistence**: during indexing, each stored chunk records optional deterministic anchor metadata (backward compatible with legacy indexes):
  - `pageNumber` (1-based PDF page, mirroring `page`),
  - `slideNumber` (1-based presentation slide for `.pptx`/`.pptm` documents, split at `## Slide N` boundaries so chunks never cross slides),
  - `charStart` / `charEnd` (0-based UTF-16 code unit offsets within the normalized page, slide, or document text),
  - `byteStart` / `byteEnd` (0-based UTF-8 byte offsets),
  - `contentSha256` (64-char hex SHA-256 of `chunk.text`).
- **Deterministic verification**: `verifyPageSlideCitation` and `verifyAssistantPageCitations` evaluate assistant page/slide citations strictly against the collection's indexed chunks without model calls or network I/O:
  - `verified`: the cited document is indexed, the claimed `pageNumber` or `slideNumber` exists in its chunks, the chunk's `contentSha256` matches its stored text, and any quoted or contextual claim text satisfies exact normalized match or deterministic lexical overlap (`>= 0.5`).
  - `unverified_page_claim`: the cited document is missing from the index, or the claimed `pageNumber` / `slideNumber` has no indexed chunk (for example, a hallucinated page number past the end of the document). If the quoted text matches another indexed page/slide, `actualPageNumber` / `actualSlideNumber` is reported.
  - `mismatch`: the claimed `pageNumber` / `slideNumber` exists in the index, but the quoted or contextual claim text does not overlap any indexed chunk on that page/slide (or stored chunk integrity fails). If another page/slide matches the text, `actualPageNumber` / `actualSlideNumber` is reported.
- **UI presentation**: `CitationVerificationBadge` pairs semantic icons and explicit English labels (`Verified`, `Unverified page claim` / `Unverified slide claim`, `Citation mismatch`) using Orvlet's `text-ui-*` scale and semantic tokens, never encoding state by color alone.

## Offline local `.zim` archive reader

- **Format support**: pure-Node async reader for OpenZIM v5 and v6 binary archives (`magicNumber === 0x044d495a`). Reads the 80-byte little-endian header, MIME type table, URL pointer list (uint64 offsets), optional legacy title pointer list (uint32 indices), directory entries (content and redirect entries), and cluster blob tables (4-byte standard and 8-byte extended v6 offsets).
- **Compression handling**:
  - Uncompressed clusters (compression codes `0` and `1`) are read directly.
  - Zlib and Zstandard clusters (codes `2` and `5`) use the native Node asynchronous decoder with a strict `maxOutputLength` cap (`16 MiB`) to prevent decompression bombs.
  - Unsupported compression codecs (such as `3` bzip2, `4` lzma2/xz, `5` zstd on runtimes without native Zstandard) return a bounded structured error (`ZimArchiveError` with code `unsupported_compression`) without crashing or leaking handles.
- **Security and resource bounds**:
  - Strictly local disk, zero network egress.
  - Files are opened with `O_RDONLY | O_NOFOLLOW` (refusing symlinks atomically), verified via `fstat` on the open descriptor as regular files, checked against `isSecretFilePath` and `hardLinkMayExposeSecret`, and bounded by file size (`16 GiB`), header/pointer table limits, cluster size (`16 MiB`), article size (`2 MiB`), maximum indexed articles per archive (`2,000`), and total extracted UTF-8 text (`32 MiB`). At most one decoded cluster stays cached per open archive.
  - HTML articles are converted deterministically to plain text (stripping `<script>`, `<style>`, and HTML tags and decoding common entities) before chunking and anchor computation.
- **Knowledge Collection integration**: `.zim` files are recognized as `kind: "zim"` by `knowledgeIndexer.ts` and indexed incrementally using streaming SHA-256 hashing over the open file so large archives are never buffered whole in memory.

## GLIE 4-Vector Spherical Visual Late-Interaction Reranker (`arXiv:2609.11808`, AX-12a)

To support high-recall visual PDF/slide retrieval (tables, charts, dense diagrams) under tight local storage and CPU budgets without touching the network:

- **Service owner (`packages/services/src/knowledge/glieVisualReranker.ts`)**: pure TypeScript, zero I/O, deterministic spherical centroid pooling, on-demand patch expansion, and exact MaxSim late-interaction rescoring preserving Orvlet's `pageNumber` / `slideNumber` and `ChunkAnchorMetadata` anchors (`@orvlet/shared/knowledge-rag-mcp`).
- **Unit-sphere normalized 4-vector centroid pooling (`compressPagePatchesToSphericalCentroids(patches, k = 4)`)**:
  - Every input patch embedding is L2-normalized onto the unit hypersphere $\mathbb{S}^{D-1}$ prior to clustering so outlier patch norms cannot distort centroid geometry.
  - Deterministic farthest-cosine seeding followed by spherical Lloyd k-means updates assigns patches by maximum cosine similarity and **re-normalizes every converged centroid onto $\mathbb{S}^{D-1}$** ($\|\hat{\mu}_c\|_2 = 1$).
  - Compressing 1,000+ visual patches per page down to $k = 4$ spherical centroids reduces per-page vector storage by $\ge 100\times$ (typically $250\times$).
- **Compact on-demand GLIE MLP patch decoder (`GliePatchDecoder`)**:
  - Compact two-layer MLP (`<= 415,000` parameters, default $D = 128$, $k = 4 \to H = 160 \to N = 16$ patches = `411,808` parameters) with residual anchor preservation (`normalize(centroid[slot % k] + residualScale * mlpDelta[slot])`).
  - Expands only the top-$M$ first-stage candidate pages on demand in `< 1 ms` CPU per page (`< 5 ms` for top-20 pages) into $N$ unit-normalized patch embeddings.
- **Exact MaxSim rescoring (`rerankPagesWithGlieMaxSim`)**:
  - Computes exact late-interaction $\text{MaxSim}(Q, \hat{D}) = \sum_{q \in Q} \max_{d \in \hat{D}} \langle q, d \rangle$ over L2-normalized query token embeddings and GLIE-decoded page patch embeddings.
  - Preserves deterministic `pageNumber`, `slideNumber`, `chunkOrdinal`, and `ChunkAnchorMetadata` citation anchors on every reranked candidate with deterministic tie-breaking.

## Failure semantics

- Unexposed or unknown collection in `--collection` mode: tool call returns `isError: true` with an explicit English message; no fallback to global search or other collections.
- Cross-collection `collection_id` override or unindexed/secret path read: refused with `isError: true`.
- Truncated, corrupt, symlinked, secret, oversized, or unsupported-compression `.zim` archive: returns a structured `ZimArchiveError` and skips the file with its reason during indexing without aborting other sources.
- Legacy indexes without anchor fields remain readable; citation verification falls back to `chunk.page` and dynamically hashes `chunk.text` when `contentSha256` is absent.

## Verification

- `packages/services/test/zimArchiveReader.test.ts`: a libzim-generated Zstandard v6 archive and synthetic OpenZIM fixtures covering header parsing, MIME table, URL/title pointer lists, uncompressed, zlib and native Zstandard clusters, HTML text extraction, graceful bounded error on oversized zstd or unsupported xz clusters, symlink (`O_NOFOLLOW`) refusal, and Knowledge Collection indexing & BM25 search over `.zim` sources.
- `packages/services/test/verifiablePageCitations.test.ts`: deterministic anchor calculation (`pageNumber`, `slideNumber`, `charStart`/`charEnd`, `byteStart`/`byteEnd`, `contentSha256`), PPTX slide chunking, verified matches, hallucinated page claims flagged `unverified_page_claim`, and wrong-page text flagged `mismatch` with `actualPageNumber`.
- `packages/services/test/glieVisualReranker.test.ts`: proves unit-sphere centroid normalization strictly improves cosine/MaxSim fidelity over unnormalized centroids when patch norms vary, 4-vector compression cuts storage `>= 100x` vs 1,000-patch pages, `GliePatchDecoder` runs `< 5 ms` for top-20 pages, and visual table/chart queries outrank text distractors while preserving exact `pageNumber` / `slideNumber` and `ChunkAnchorMetadata` anchors.
- `apps/orvlet-cli/packages/cli/test/collection-rag-mcp.test.ts`: live stdio MCP client driving `orvlet mcp serve --collection <id>` proving strictly 2 tools exposed, refusal when `exposeAsScopedMcp` is false, cross-collection refusal, secret-file refusal, and untrusted-content tag neutralization.
- `packages/ui/test/citationVerificationBadge.test.tsx`: rendered verification badge states (`verified`, `unverified_page_claim`, `mismatch`), semantic text labels, and accessibility checks.
- Global checks: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, `node scripts/check-workspace-freshness.mjs`.
