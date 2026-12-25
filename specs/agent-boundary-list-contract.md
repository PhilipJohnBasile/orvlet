# Pre-run agent boundary list contract card and atomic kill switch

Ledger row `#3284` (`r/LocalLLM` Engineering Council Lane `LLM-P1-D`). Unifies Orvlet's existing enforcement primitives (`specs/command-sandbox.md`, `specs/tool-approvals.md`, `specs/offline-mode.md`, `specs/apple-connectors.md`, and MCP server configuration) into a deterministic, exportable pre-run Boundary List Contract Card with live policy reflection and a one-click atomic Kill Switch.

## Goal

Before an autonomous task or scheduled automation executes, users need a single auditable summary of what the agent can read, write, reach over the network, invoke via connectors/MCP, and which irreversible actions require explicit confirmation — paired with a reliable one-click Kill Switch that immediately stops active runs and pauses scheduled triggers without leaving background automations firing.

## Ownership and architecture

- **Pure contract compiler and exporter (`packages/shared/src/boundary-list-contract.ts`, exported as `@orvlet/shared/boundary-list-contract`)**:
  - Deterministically derives a canonical `AgentBoundaryListContract` directly from active policy inputs:
    - Subject metadata: `subjectKind` (`"autonomous-task" | "scheduled-automation"`), `subjectId`, `subjectTitle`, `workspacePath`, `workspaceIdentity` (resolved as `workspaceKey = workspaceIdentity?.trim() || workspacePath`).
    - Active OS sandbox policy (`CommandSandboxPolicy`, `CommandSandboxEnforcement`, additional project folders).
    - Network allowlist and Work Offline state (`offlineMode`, `network` mode, resolved `allowedDomains` + `COMMAND_SANDBOX_NETWORK_PRESETS`, Unix-domain socket rules).
    - Permission mode and approval gates (`PermissionApprovalMode`, `OrvletProjectPermissionRules`, `outsideReads`, `outsideWrites`, `deletions`, `autoReject`, secret-file read guard).
    - Enabled connectors (e.g., Apple data connectors and account connectors, marking always-ask tools such as `messages_send` and offline-blocked network tools).
    - Active MCP servers and per-server tool allow/deny filters.
  - Computes a canonical lowercase 64-hex SHA-256 `fingerprintSha256` over the normalized contract payload (pure FIPS 180-4 implementation safe in Node, Electron renderer, and Web without `node:crypto`). Any change to sandbox, network, offline mode, permission rules, connectors, or MCP tool filters immediately changes `fingerprintSha256`.
  - Exports canonical Markdown (`exportBoundaryListMarkdown`) and canonical JSON (`exportBoundaryListJson`) suitable for audit logs, review tickets, or offline archival.
- **Atomic kill-switch orchestrator (`packages/services/src/safety/boundaryKillSwitch.ts`, exported as `@orvlet/services/safety/boundaryKillSwitch`)**:
  - Single owner of executing an atomic emergency stop across active turns and scheduled triggers for a workspace or explicit target list.
  - Accepts injected ports compatible with Orvlet's `IOrvletTaskService` (`stopGeneration`) and `AutomationService` (`list`, `setEnabled(id, false, scope)`, optional `cancelRun`).
  - Resolves workspace scope via `workspaceIdentity?.trim() || workspacePath` so a remote workspace is never confused with a local workspace sharing a path.
  - Executes all turn aborts, scheduled automation pauses (`enabled = false`), and optional running automation run cancellations in one atomic batch (`Promise.allSettled`), deduplicating target IDs and returning an explicit `BoundaryKillSwitchReport`:
    - `status`: `"completed" | "partial" | "noop"`
    - `triggeredAt`, `workspaceKey`, optional `reason`
    - `abortedTurnIds`: exact turn/task IDs aborted
    - `pausedScheduleIds`: exact scheduled automation IDs paused
    - `cancelledAutomationRunIds`: exact automation run IDs cancelled
    - `errors`: structured array of any partial failures (`kind`, `targetId`, `message`), never silently swallowed.
  - Logs execution summary through `createServiceLogger("BoundaryKillSwitch")` without secrets or prompt contents.
- **UI component (`packages/ui/src/safety/BoundaryListCard.tsx`, mounted via `packages/ui/src/settings/AgentBoundaryListSection.tsx` in Settings → Command sandbox)**:
  - Renders the Pre-Run Agent Boundary List Contract Card using `DESIGN.md` semantic tokens (`bg-card`, `border-card-border`, `bg-surface`, `text-foreground`, `text-foreground-subtle`, `text-destructive`, `text-ui-*` typography scale, zero native `<select>`).
  - Accepts live policy input (`policyInput`) or a pre-compiled `contract`; when `policyInput` changes (including live sandbox mode, network allowlist, or Work Offline updates), the displayed readable/writable scopes, allowed network destinations, irreversible-action gates, connectors, MCP filters, and SHA-256 fingerprint update immediately on the next render without manual reload.
  - Provides **Export Markdown** and **Export JSON** actions.
  - Provides a prominent **Kill switch** action (`variant="destructive"`) protected by an `AlertDialog` confirmation showing exact counts of active turns and active schedules that will be stopped/paused, then invokes `orvletTaskService.stopGeneration` and `orvletAgentService.setAutomationEnabled(..., false)` / `cancelAutomationRun` via `Promise.allSettled` and displays the exact execution receipt (`abortedTurnIds`, `pausedScheduleIds`, and any partial failure notices).

## Invariants and failure semantics

1. **Deterministic projection**:
   - Identical policy inputs (regardless of input array order for domains, presets, connectors, or MCP tools) produce identical normalized fields, identical `fingerprintSha256`, and byte-identical JSON/Markdown exports.
2. **Work Offline precedence**:
   - When `offlineMode === true`, effective `network.policyMode` is `"offline-override"`, `network.allowedDestinations` reports zero external destinations, and network-requiring connector tools are flagged as blocked offline while retaining the underlying configured allowlist for audit visibility.
3. **Never widens permissions**:
   - The Boundary List Contract Card is a read-only projection of real enforcement policy. Rendering or exporting it never modifies sandbox, permission, connector, or MCP state.
4. **Atomic kill-switch error transparency**:
   - A failure to abort one turn never prevents pausing scheduled automations, and a failure to pause one schedule never prevents aborting running turns.
   - Partial failures set `status: "partial"` and return both succeeded IDs and structured error entries so the user knows immediately what stopped and what still needs attention.
5. **Local-first and privacy**:
   - Zero telemetry, zero network egress, never includes credential values or environment secrets in the contract, exports, or kill-switch logs.

## Verification

- Pure contract tests (`packages/shared/test/boundaryListContract.row3284.test.ts`): deterministic compilation, SHA-256 fingerprint change on every sandbox/filesystem/network/offline/permission/connector/MCP mutation, order-independence, and clean Markdown/JSON export formatting.
- Service kill-switch tests (`packages/services/test/boundaryKillSwitch.row3284.test.ts`): atomic abort of multiple running turns + pause of active scheduled automations, workspace-identity isolation, idempotent `noop` when nothing is active, and partial-failure transparency without silent swallowing.
- UI tests (`packages/ui/test/boundaryListCard.row3284.test.tsx`): live refresh on policy updates (sandbox/network/MCP/permission changes update visible scopes and fingerprint immediately), Markdown/JSON export callbacks, confirmed one-click Kill Switch dialog execution, receipt rendering, and zero native `<select>`.

The settings kill switch discovers running runner jobs including jobs of paused schedules, requests cancellation in the selected workspace and reports each accepted run ID or discovery/cancellation error.
