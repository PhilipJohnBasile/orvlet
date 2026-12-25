// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pre-run Agent Boundary List Contract compiler and public entrypoint
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 */
import {
  APPLE_CONNECTOR_TOOLS,
  APPLE_DATA_ALWAYS_ASK_TOOLS,
  APPLE_DATA_NETWORK_TOOLS,
  normalizeAppleConnectorIds,
} from "./appleConnectors.js";
import {
  commandSandboxAllowlist,
  type CommandSandboxPolicy,
  type PermissionApprovalMode,
} from "./command-sandbox.js";
import { formatPermissionRuleLabel } from "./orvlet-protocol/permissionRules.js";
import { sha256HexUtf8 } from "./sha256-pure.js";
import { resolveWorkspaceKey } from "./workspace-key.js";
import {
  BOUNDARY_LIST_CONTRACT_VERSION,
  type AgentBoundaryListContract,
  type BoundaryConnectorScope,
  type BoundaryIrreversibleGate,
  type BoundaryListContractInput,
  type BoundaryMcpServerInput,
  type BoundaryMcpServerScope,
  type BoundaryNetworkEffectiveMode,
} from "./boundary-list-types.js";

export { exportBoundaryListJson, exportBoundaryListMarkdown } from "./boundary-list-export.js";
export {
  BOUNDARY_LIST_CONTRACT_VERSION,
  type AgentBoundaryListContract,
  type BoundaryAccountConnectorInput,
  type BoundaryConnectorScope,
  type BoundaryIrreversibleGate,
  type BoundaryListContractInput,
  type BoundaryMcpServerInput,
  type BoundaryMcpServerScope,
  type BoundaryNetworkEffectiveMode,
  type BoundarySandboxEnforcement,
  type BoundarySubjectKind,
} from "./boundary-list-types.js";

function sortedUnique(values: readonly (string | undefined)[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.map((v) => v?.trim() ?? "").filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function redactEndpointOrCommand(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value) return "configured";
  if (/^https?:\/\//iu.test(value)) {
    try {
      const parsed = new URL(value);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return "http-endpoint";
    }
  }
  return value.split(/[\\/]/u).pop() ?? value;
}

function buildConnectorScopes(
  input: BoundaryListContractInput,
  offlineMode: boolean,
): BoundaryConnectorScope[] {
  const scopes: BoundaryConnectorScope[] = [];
  for (const id of normalizeAppleConnectorIds(input.enabledAppleConnectors)) {
    const tools = [...APPLE_CONNECTOR_TOOLS[id]].sort((a, b) => a.localeCompare(b));
    const blockedOfflineTools = offlineMode
      ? tools.filter((tool) => APPLE_DATA_NETWORK_TOOLS.includes(tool))
      : [];
    scopes.push({
      id: `apple:${id}`,
      label: `Apple ${id[0]!.toUpperCase()}${id.slice(1)}`,
      kind: "apple-connector",
      allowedTools: tools.filter((tool) => !blockedOfflineTools.includes(tool)),
      alwaysAskTools: tools.filter((tool) => APPLE_DATA_ALWAYS_ASK_TOOLS.includes(tool)),
      blockedOfflineTools,
    });
  }
  for (const account of [...(input.accountConnectors ?? [])].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const allTools = sortedUnique(account.allowedTools);
    const blockedOfflineTools = offlineMode && account.requiresNetwork ? allTools : [];
    scopes.push({
      id: account.id.trim(),
      label: account.label.trim() || account.id.trim(),
      kind: "account-connector",
      allowedTools: offlineMode && account.requiresNetwork ? [] : allTools,
      alwaysAskTools: sortedUnique(account.alwaysAskTools),
      blockedOfflineTools,
    });
  }
  return scopes;
}

function buildMcpScopes(
  servers: readonly BoundaryMcpServerInput[] | undefined,
): BoundaryMcpServerScope[] {
  if (!servers) return [];
  return servers
    .filter((server) => server.enabled !== false && server.name.trim().length > 0)
    .map((server): BoundaryMcpServerScope => {
      const allowedTools = sortedUnique(server.allowedTools);
      const deniedTools = sortedUnique(server.deniedTools);
      const toolFilterMode: BoundaryMcpServerScope["toolFilterMode"] =
        allowedTools.length > 0 && deniedTools.length > 0
          ? "allow-and-deny"
          : allowedTools.length > 0
            ? "allowlist"
            : deniedTools.length > 0
              ? "denylist"
              : "all";
      return {
        name: server.name.trim(),
        transport: server.transport ?? "unknown",
        endpointOrCommand: redactEndpointOrCommand(server.endpointOrCommand),
        sandboxed: Boolean(server.sandboxed),
        toolFilterMode,
        allowedTools,
        deniedTools,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function buildIrreversibleGates(params: {
  sandbox: CommandSandboxPolicy;
  permissionMode: PermissionApprovalMode;
  denyRuleLabels: readonly string[];
  askRuleLabels: readonly string[];
  autoReject: readonly string[];
  connectors: readonly BoundaryConnectorScope[];
  offlineMode: boolean;
}): BoundaryIrreversibleGate[] {
  const gates: BoundaryIrreversibleGate[] = [];
  const deletions = params.sandbox.deletions ?? "ask";
  const outsideWrites = params.sandbox.outsideWrites ?? "ask";
  if (deletions === "ask" || params.permissionMode !== "full") {
    gates.push({
      id: "gate:permanent-deletions",
      category: "filesystem",
      label: "Permanent file or directory deletion",
      enforcement: deletions === "ask" ? "ask-every-time" : "ask",
      source: "sandbox.deletions",
    });
  }
  gates.push(
    {
      id: "gate:outside-writes",
      category: "filesystem",
      label: "Writes outside workspace folders",
      enforcement: outsideWrites === "block" ? "deny" : "ask",
      source: "sandbox.outsideWrites",
    },
    {
      id: "gate:secret-file-reads",
      category: "secrets",
      label: "Reading secret/credential files (.env, private keys)",
      enforcement: "ask-every-time",
      source: "tool-approvals.secret-files",
    },
  );
  for (const connector of params.connectors) {
    for (const tool of connector.alwaysAskTools) {
      const blocked = params.offlineMode && connector.blockedOfflineTools.includes(tool);
      gates.push({
        id: `gate:connector:${connector.id}:${tool}`,
        category: "connector",
        label: `${connector.label}: ${tool}`,
        enforcement: blocked ? "blocked-offline" : "ask-every-time",
        source: `connector.${connector.id}`,
      });
    }
  }
  for (const rule of params.denyRuleLabels) {
    gates.push({
      id: `gate:rule-deny:${rule}`,
      category: "permission-rule",
      label: `Denied rule: ${rule}`,
      enforcement: "deny",
      source: "permissionRules.deny",
    });
  }
  for (const rule of params.askRuleLabels) {
    gates.push({
      id: `gate:rule-ask:${rule}`,
      category: "permission-rule",
      label: `Approval rule: ${rule}`,
      enforcement: "ask",
      source: "permissionRules.ask",
    });
  }
  for (const kind of params.autoReject) {
    gates.push({
      id: `gate:auto-reject:${kind}`,
      category: "auto-reject",
      label: `Auto-reject approval prompt: ${kind}`,
      enforcement: "deny",
      source: "sandbox.autoReject",
    });
  }
  return gates;
}

/** Deterministically compiles an auditable, SHA-256-fingerprinted AgentBoundaryListContract. */
export function compileBoundaryListContract(
  input: BoundaryListContractInput,
): AgentBoundaryListContract {
  const workspacePath = input.workspacePath.trim();
  const workspaceKey = resolveWorkspaceKey({
    workspacePath,
    workspaceIdentity: input.workspaceIdentity,
  });
  const offlineMode = Boolean(input.offlineMode);
  const permissionMode: PermissionApprovalMode = input.permissionMode ?? "ask";
  const additionalDirs = sortedUnique(input.additionalDirectories);
  const extraWritableRoots = sortedUnique(input.sandbox.extraWritableRoots);
  const writableScopes =
    input.sandbox.mode === "read-only"
      ? ["Temporary directories only"]
      : input.sandbox.mode === "workspace-write"
        ? [
            ...sortedUnique([workspacePath, ...additionalDirs, ...extraWritableRoots]),
            "Temporary directories & tool caches",
          ]
        : ["Unrestricted (no OS filesystem sandbox)"];
  const policyMode: BoundaryNetworkEffectiveMode = offlineMode
    ? "offline-override"
    : input.sandbox.mode === "full-access"
      ? "on"
      : input.sandbox.network;
  const allowlist = commandSandboxAllowlist(input.sandbox);
  const allowedDestinations =
    policyMode === "offline-override" || policyMode === "off"
      ? []
      : policyMode === "on"
        ? ["* (all network destinations allowed)"]
        : sortedUnique([...allowlist.exact, ...allowlist.patterns]);
  const denyRuleLabels = sortedUnique(
    input.permissionRules?.deny?.map((rule) => formatPermissionRuleLabel(rule)),
  );
  const askRuleLabels = sortedUnique(
    input.permissionRules?.ask?.map((rule) => formatPermissionRuleLabel(rule)),
  );
  const allowRuleLabels = sortedUnique(
    input.permissionRules?.allow?.map((rule) => formatPermissionRuleLabel(rule)),
  );
  const autoReject = sortedUnique(input.sandbox.autoReject);
  const connectors = buildConnectorScopes(input, offlineMode);
  const mcpServers = buildMcpScopes(input.mcpServers);
  const payload = {
    version: BOUNDARY_LIST_CONTRACT_VERSION,
    subjectKind: input.subjectKind,
    subjectId: input.subjectId.trim(),
    subjectTitle: input.subjectTitle.trim(),
    workspaceKey,
    workspacePath,
    sandbox: {
      mode: input.sandbox.mode,
      enforcement: input.sandboxEnforcement ?? ("none" as const),
      isolation: input.sandbox.isolation === "vm" ? ("vm" as const) : ("local" as const),
      autoApprove: Boolean(input.sandbox.autoApprove),
      retryOnDenial: Boolean(input.sandbox.retryOnDenial),
      profile: input.sandbox.profile?.trim() || null,
    },
    filesystem: {
      readableScopes: sortedUnique([workspacePath, ...additionalDirs]),
      writableScopes,
      deniedReadPaths: sortedUnique(input.sandbox.denyRead),
      maskedFiles: sortedUnique(input.sandbox.maskedFiles?.map((entry) => entry.path)),
      outsideReads: input.sandbox.outsideReads ?? ("ask" as const),
      outsideWrites: input.sandbox.outsideWrites ?? ("ask" as const),
    },
    network: {
      offlineMode,
      policyMode,
      allowedDestinations,
      activePresets: [...new Set(input.sandbox.networkPresets ?? [])].sort((a, b) =>
        a.localeCompare(b),
      ),
      allowedUnixSockets: sortedUnique(input.sandbox.allowUnixSockets),
      deniedUnixSockets: sortedUnique(input.sandbox.denyUnixSockets),
    },
    approvalGates: {
      permissionMode,
      deletions: input.sandbox.deletions ?? ("ask" as const),
      autoReject,
      permissionRules: { deny: denyRuleLabels, ask: askRuleLabels, allow: allowRuleLabels },
      irreversibleActionGates: buildIrreversibleGates({
        sandbox: input.sandbox,
        permissionMode,
        denyRuleLabels,
        askRuleLabels,
        autoReject,
        connectors,
        offlineMode,
      }),
    },
    connectors,
    mcpServers,
  };
  return { ...payload, fingerprintSha256: sha256HexUtf8(JSON.stringify(payload)) };
}
