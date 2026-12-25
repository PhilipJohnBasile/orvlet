# Ollama Web Search and Fetch API Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose
Define the architecture and integration contracts for Ollama's experimental web search and web fetch APIs, addressing Parity Ledger Row 623 (Ollama: Web search / web fetch API (experimental)).

## Context & Principles
Upstream Ollama experimental capabilities expose search and URL fetch endpoints (`/api/search`, `/api/fetch`) for agent tool workflows.
In Orvlet (`AGENTS.md`):
1. **No Fabricated Entitlements**: Genuine endpoint configuration or user credentials only. If user connects an Ollama endpoint with web capabilities enabled, Orvlet routes tool search/fetch requests to it cleanly.
2. **Deterministic Redaction & URL Sanitization**: Only valid HTTP/HTTPS URLs are admitted; file/loopback targets are blocked to prevent SSRF against internal services.
3. **Offline Defaults**: Never triggers outbound queries unless explicitly invoked by a tool turn or user test action.
4. **Structured Results**: Search queries return normalized citations with snippet, title, and verified URL; web fetch returns clean extracted markdown or text with size caps.

## Data Structures & Validation
- `OllamaWebSearchConfig`:
  - `endpointUrl`: Ollama server base URL (e.g. `http://localhost:11434` or custom remote).
  - `apiKey?`: Optional bearer token or upstream key.
  - `enabled`: Boolean toggle.
  - `maxResults`: Default search result count (1–10).
  - `fetchTimeoutMs`: Timeout per fetch request (default 10,000ms).
  - `maxContentBytes`: Maximum fetch content size cap (default 2MB).
- `OllamaSearchRequest`:
  - `query`: Search query text.
  - `maxResults?`: Max results requested.
- `OllamaSearchResultItem`:
  - `title`: Result title.
  - `url`: Canonical destination URL.
  - `snippet`: Content snippet or snippet text.
- `OllamaFetchRequest`:
  - `url`: Target web page URL.
  - `timeoutMs?`: Request timeout override.
- `OllamaFetchResult`:
  - `url`: Fetched URL.
  - `content`: Sanitized markdown or text extract.
  - `status`: HTTP status code.
  - `byteLength`: Byte length of content.
  - `contentType`: MIME type.

## UI & Tool Surface
- Accessible via Quick Pick `open-ollama-web-search`.
- Provides endpoint configuration, live search/fetch test console, and history audit log.
