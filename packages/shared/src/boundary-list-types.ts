// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Shared pure types for the Pre-Run Agent Boundary List Contract
 * (specs/agent-boundary-list-contract.md, ledger row #3284).
 *
 * Leaf module: zero imports from compiler or exporters (acyclic DAG).
 */
import type { AppleConnectorId } from "./appleConnectors.js";
import type {
  CommandSandboxMode,
  CommandSandboxNetwork,
  CommandSandboxNetworkPreset,
  CommandSandboxPolicy,
  PermissionApprovalMode,
} from "./command-sandbox.js";
import type { OrvletProjectPermissionRules } from "./orvlet-protocol/permissionRules.js";

export const BOUNDARY_LIST_CONTRACT_VERSION = 1 as const;

export type BoundarySubjectKind = "autonomous-task" | "scheduled-automation";
export type BoundarySandboxEnforcement = "seatbelt" | "bubblewrap" | "none";
export type BoundaryNetworkEffectiveMode = CommandSandboxNetwork | "offline-override";

export interface BoundaryAccountConnectorInput {
  readonly id: string;
  readonly label: string;
  readonly allowedTools?: readonly string[];
  readonly alwaysAskTools?: readonly string[];
  readonly requiresNetwork?: boolean;
}

export interface BoundaryMcpServerInput {
  readonly name: string;
  readonly enabled?: boolean;
  readonly transport?: "stdio" | "http" | "sse" | "unknown";
  readonly endpointOrCommand?: string;
  readonly sandboxed?: boolean;
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
}

export interface BoundaryListContractInput {
  readonly subjectKind: BoundarySubjectKind;
  readonly subjectId: string;
  readonly subjectTitle: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly additionalDirectories?: readonly string[];
  readonly sandbox: CommandSandboxPolicy;
  readonly sandboxEnforcement?: BoundarySandboxEnforcement;
  readonly offlineMode?: boolean;
  readonly permissionMode?: PermissionApprovalMode;
  readonly permissionRules?: Partial<OrvletProjectPermissionRules>;
  readonly enabledAppleConnectors?: readonly AppleConnectorId[];
  readonly accountConnectors?: readonly BoundaryAccountConnectorInput[];
  readonly mcpServers?: readonly BoundaryMcpServerInput[];
}

export interface BoundaryIrreversibleGate {
  readonly id: string;
  readonly category: "filesystem" | "secrets" | "connector" | "permission-rule" | "auto-reject";
  readonly label: string;
  readonly enforcement: "ask-every-time" | "ask" | "deny" | "blocked-offline";
  readonly source: string;
}

export interface BoundaryConnectorScope {
  readonly id: string;
  readonly label: string;
  readonly kind: "apple-connector" | "account-connector";
  readonly allowedTools: readonly string[];
  readonly alwaysAskTools: readonly string[];
  readonly blockedOfflineTools: readonly string[];
}

export interface BoundaryMcpServerScope {
  readonly name: string;
  readonly transport: "stdio" | "http" | "sse" | "unknown";
  readonly endpointOrCommand: string;
  readonly sandboxed: boolean;
  readonly toolFilterMode: "all" | "allowlist" | "denylist" | "allow-and-deny";
  readonly allowedTools: readonly string[];
  readonly deniedTools: readonly string[];
}

export interface AgentBoundaryListContract {
  readonly version: typeof BOUNDARY_LIST_CONTRACT_VERSION;
  readonly subjectKind: BoundarySubjectKind;
  readonly subjectId: string;
  readonly subjectTitle: string;
  readonly workspaceKey: string;
  readonly workspacePath: string;
  readonly sandbox: {
    readonly mode: CommandSandboxMode;
    readonly enforcement: BoundarySandboxEnforcement;
    readonly isolation: "local" | "vm";
    readonly autoApprove: boolean;
    readonly retryOnDenial: boolean;
    readonly profile: string | null;
  };
  readonly filesystem: {
    readonly readableScopes: readonly string[];
    readonly writableScopes: readonly string[];
    readonly deniedReadPaths: readonly string[];
    readonly maskedFiles: readonly string[];
    readonly outsideReads: "ask" | "always-ask" | "block";
    readonly outsideWrites: "ask" | "block";
  };
  readonly network: {
    readonly offlineMode: boolean;
    readonly policyMode: BoundaryNetworkEffectiveMode;
    readonly allowedDestinations: readonly string[];
    readonly activePresets: readonly CommandSandboxNetworkPreset[];
    readonly allowedUnixSockets: readonly string[];
    readonly deniedUnixSockets: readonly string[];
  };
  readonly approvalGates: {
    readonly permissionMode: PermissionApprovalMode;
    readonly deletions: "ask" | "mode";
    readonly autoReject: readonly string[];
    readonly permissionRules: {
      readonly deny: readonly string[];
      readonly ask: readonly string[];
      readonly allow: readonly string[];
    };
    readonly irreversibleActionGates: readonly BoundaryIrreversibleGate[];
  };
  readonly connectors: readonly BoundaryConnectorScope[];
  readonly mcpServers: readonly BoundaryMcpServerScope[];
  readonly fingerprintSha256: string;
}
