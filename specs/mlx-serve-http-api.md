# OpenAI-Compatible Streaming Chat API Endpoint

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
High-performance local HTTP server exposing standard `/v1/chat/completions` and `/v1/models` endpoints directly from Orvlet, enabling external tools and extensions to access on-device models with streaming tokens.

## Architecture
- **Layer**: `packages/shared/src/advancedModelInference.ts` defines `LocalStreamingEndpointStatus`.
- **Service**: `packages/services/src/models/advancedModelInferenceService.ts` queries HTTP endpoint state via `getEndpointStatus`.
- **UI**: `packages/ui/src/models/AdvancedModelInferenceInspector.tsx` renders live endpoint URL, port, active connections, and streaming telemetry.
- **Specification**: See [specs/advanced-model-inference.md](advanced-model-inference.md).

## Verification
- Automated test suite: `tests/advanced-model-inference.test.ts`.
- Architecture governance: `pnpm architecture:check`.
