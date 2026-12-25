# Local Community Agent Tool & MCP Marketplace Importer

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Browse, validate, import, and export curated catalogs of model definitions, agent tools, and MCP server profiles from local JSON/YAML manifests without hardcoded cloud catalogs.

## Architecture
- **Layer**: `packages/shared/src/customModelCatalog.ts` defines catalog schemas, validation functions, and metadata.
- **Service**: `packages/services/src/models/customModelCatalogService.ts` manages catalog imports, additions, and exports.
- **UI**: Custom model catalog dialog and settings manager.
- **Specification**: See [specs/custom-model-catalog.md](custom-model-catalog.md).

## Verification
- Automated test suite: `tests/custom-model-catalog.test.ts`.
- Architecture governance: `pnpm architecture:check`.
