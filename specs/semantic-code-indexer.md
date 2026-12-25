# Persistent Semantic Code Indexer Specification

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## Overview

The Persistent Semantic Code Indexer manages local vector-backed symbol and file chunk indexes for codebases. In conformance with Orvlet's standalone desktop workbench principles, all code parsing, chunking, embeddings generation, and vector search execute locally or via user-selected local models (e.g. `nomic-embed-text` or MLX embeddings) without sending code to third-party indexing clouds.

## Key Capabilities

1. **Incremental Code Parsing & Chunking**:
   - Chunks source code using syntax-aware boundary heuristics (functions, classes, blocks) with token budget limits.
   - Detects file additions, updates, and deletions, automatically purging stale vectors from the index.

2. **Persistent Vector Storage & Retrieval**:
   - Stores chunk embeddings with metadata (file path, line range, symbol signature, content hash).
   - Fast cosine similarity semantic retrieval returning top-k matching code locations.

3. **Workspace Isolation & Lifecycle**:
   - Indexes are strictly segregated per workspace root path / workspace identity.
   - Index re-scan triggers, status metrics (indexed file count, chunk count, last updated timestamp), and manual purge.

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +------------------------------+  +---------------------+  |
|  | SemanticCodeIndexerDialog    |  | /codesearch Command |  |
|  +--------------+---------------+  +----------+----------+  |
|                 |                             |             |
|  +--------------v-----------------------------v----------+  |
|  | SemanticCodeIndexerService (Workspace Vector Store)   |  |
|  +--------------+-----------------------------+----------+  |
|                 |                             |             |
|  +--------------v-------------+  +------------v----------+  |
|  | Incremental AST Chunker    |  | Vector Similarity     |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- Code never leaves the local machine during semantic indexing.
- Files matching `.gitignore` or sensitive file paths (e.g. `.env`, `.pem`) are ignored by default.
