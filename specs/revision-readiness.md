# Revision-fresh evidence and fail-closed readiness (row 2959)

Source: an earlier project's `gates.py` (MIT, owner-authored); code is Orvlet's (NOTICE.md).
`@orvlet/shared/revision-readiness` is pure over `GraphMemory` (`specs/graph-memory.md`).

A subject (a pull request, branch or task) is **ready for an exact revision** only when all three hold:
1. a **complete, verified ingestion receipt** attached to the subject at exactly that revision (`recordIngestionReceipt`;
   the Host's `system` writer only, never a model);
2. a **verified successful run** (`currentValidation`) that validated the subject at exactly that revision;
3. **no current blocker** (`BLOCKED_BY`, `AWAITING`, `NEEDS`).

Anything else is not ready, and `readinessReport.reasons` names each missing condition: no complete receipt, no
validating run, each blocker, and evidence that belongs to another revision (stale evidence never authorizes the current
revision). A receipt for another revision, an incomplete receipt, an unverified run and a model-written "receipt" all
leave it closed (a model write is stored unverified, `specs/graph-memory.md`, "Trust rule").

Served read-only by the `brain` MCP server as `brain_readiness` (`specs/orvlet-brain-mcp.md`). Nothing in the server can
create verified evidence, so the gate there always reports what is missing. Tests: `tests/revision-readiness.row2959.test.ts`
(the blueprint's gate cases) and the real app run of `tests/fixtures/brain-mcp-real-app.row2971.mjs`.
