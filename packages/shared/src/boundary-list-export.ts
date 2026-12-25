// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Deterministic Markdown and JSON exporters for AgentBoundaryListContract
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 *
 * Pure module: safe in Node, Electron renderer, and Web environments.
 */
import type { AgentBoundaryListContract } from "./boundary-list-types.js";

function mdBullets(items: readonly string[], emptyLabel = "_None_"): string[] {
  if (items.length === 0) return [emptyLabel];
  return items.map((item) => `- \`${item}\``);
}

/** Exports an AgentBoundaryListContract as deterministic, auditable Markdown. */
export function exportBoundaryListMarkdown(contract: AgentBoundaryListContract): string {
  const lines: string[] = [
    `# Agent Boundary List Contract: ${contract.subjectTitle}`,
    "",
    `- **Subject:** ${contract.subjectKind} (\`${contract.subjectId}\`)`,
    `- **Workspace:** \`${contract.workspaceKey}\``,
    `- **Sandbox:** \`${contract.sandbox.mode}\` (enforcement: \`${contract.sandbox.enforcement}\`, isolation: \`${contract.sandbox.isolation}\`)`,
    `- **Permission mode:** \`${contract.approvalGates.permissionMode}\``,
    `- **Network policy:** \`${contract.network.policyMode}\`${contract.network.offlineMode ? " (Work offline active)" : ""}`,
    `- **Contract SHA-256:** \`${contract.fingerprintSha256}\``,
    "",
    "## Filesystem Scopes",
    "### Readable Scopes",
    ...mdBullets(contract.filesystem.readableScopes),
    "### Writable Scopes",
    ...mdBullets(contract.filesystem.writableScopes),
    "### Denied Read Paths",
    ...mdBullets(contract.filesystem.deniedReadPaths),
    "",
    "## Allowed Network Destinations",
    ...mdBullets(contract.network.allowedDestinations, "_None (network blocked)_"),
    "",
    "## Irreversible-Action Approval Gates",
    ...(contract.approvalGates.irreversibleActionGates.length === 0
      ? ["_None_"]
      : contract.approvalGates.irreversibleActionGates.map(
          (gate) => `- [${gate.enforcement}] ${gate.label} (\`${gate.source}\`)`,
        )),
    "",
    "## Connectors",
    ...(contract.connectors.length === 0
      ? ["_None enabled_"]
      : contract.connectors.map(
          (c) =>
            `- **${c.label}** (\`${c.id}\`): allowed=${c.allowedTools.join(", ") || "none"}; always-ask=${c.alwaysAskTools.join(", ") || "none"}${c.blockedOfflineTools.length > 0 ? `; blocked-offline=${c.blockedOfflineTools.join(", ")}` : ""}`,
        )),
    "",
    "## MCP Servers & Tool Filters",
    ...(contract.mcpServers.length === 0
      ? ["_None active_"]
      : contract.mcpServers.map(
          (s) =>
            `- **${s.name}** (${s.transport}, \`${s.endpointOrCommand}\`, sandboxed=${s.sandboxed ? "yes" : "no"}, filter=${s.toolFilterMode}${s.allowedTools.length > 0 ? `, allow=[${s.allowedTools.join(", ")}]` : ""}${s.deniedTools.length > 0 ? `, deny=[${s.deniedTools.join(", ")}]` : ""})`,
        )),
    "",
  ];
  return lines.join("\n");
}

/** Exports an AgentBoundaryListContract as deterministic pretty-printed JSON. */
export function exportBoundaryListJson(contract: AgentBoundaryListContract): string {
  return `${JSON.stringify(contract, null, 2)}\n`;
}
