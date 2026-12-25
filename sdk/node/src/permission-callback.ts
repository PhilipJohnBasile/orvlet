// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// The permission callback's request and answer types and the ACP answer they map to
// (specs/sdk-embedding.md, "Permission callback").

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

/** The subagent whose tool call asks (specs/sdk-embedding.md, "Permission callback"). */
export interface PermissionRequestSubagent {
  agentId: string;
  agentType: string;
  description?: string;
  childSessionId: string;
}

/** Hints for the program's own prompt. */
export interface PermissionRequestHints {
  /** Decline unless the person is sure: secrets, leaving the sandbox, account steps, plugin changes, critical risk. */
  declineByDefault: boolean;
  /** An "always" option exists; false means the request can only be answered once. */
  allowAlways: boolean;
  /** An edited input may be returned with an allow decision. */
  editableInput: boolean;
}

export interface PermissionRequest {
  sessionId: string;
  /** Identifies this request for {@link OrvletAcpClient.respondToPermission}. */
  requestId: string;
  toolCallId: string;
  title: string;
  kind?: string;
  /** The tool's own name (`Write`, `Bash`, `mcp__server__tool`). */
  toolName?: string;
  rawInput?: unknown;
  /** The same as `rawInput`. */
  input?: unknown;
  /** Why Orvlet asks. */
  reason?: string;
  /** Set when a subagent (also one running in the background) made the call. */
  subagent?: PermissionRequestSubagent;
  /** The MCP server of an MCP tool. */
  mcpServer?: string;
  /** The rules an "always" option would store (Orvlet permission updates). */
  suggestedRules: unknown[];
  hints: PermissionRequestHints;
  options: PermissionOption[];
  /** Aborted when the agent withdraws this request; late handler decisions are discarded. */
  signal: AbortSignal;
}

/** A decision with more than an option id: an edited input to allow, or a message for the model. */
export type PermissionDecision =
  | { behavior: "allow"; optionId?: string; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message?: string };

/** Returned by a handler that answers later with {@link OrvletAcpClient.respondToPermission}. */
export const DEFER_PERMISSION: unique symbol = Symbol("orvlet.deferPermission");

export type ApprovalAnswer = string | null | PermissionDecision | typeof DEFER_PERMISSION;

/**
 * Returns the option id to select, null to deny, a {@link PermissionDecision}, or
 * {@link DEFER_PERMISSION} to answer later by request id. There is no approve-all default; an
 * unanswered request is denied when the agent's approval timeout ends.
 */
export type ApprovalHandler = (request: PermissionRequest) => ApprovalAnswer | Promise<ApprovalAnswer>;
/** The ACP answer for a handler's decision; anything unclear is a deny. */
export function permissionResult(chosen: Exclude<ApprovalAnswer, typeof DEFER_PERMISSION>, options: PermissionOption[]): unknown {
  const deny = options.find((entry) => entry.kind === "reject_once");
  const denied = (message?: string) =>
    deny
      ? { outcome: { outcome: "selected", optionId: deny.optionId }, ...(message ? { _meta: { "orvlet/message": message } } : {}) }
      : { outcome: { outcome: "cancelled" } };
  if (chosen === null) return denied();
  if (typeof chosen === "string") {
    const option = options.find((entry) => entry.optionId === chosen);
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : denied();
  }
  if (chosen.behavior === "deny") return denied(chosen.message);
  const option = chosen.optionId
    ? options.find((entry) => entry.optionId === chosen.optionId)
    : options.find((entry) => entry.kind === "allow_once");
  if (!option || option.kind === "reject_once") return denied();
  // An edited input goes only with Allow once (the agent checks it again).
  if (chosen.updatedInput && option.kind !== "allow_once") return denied();
  return {
    outcome: { outcome: "selected", optionId: option.optionId },
    ...(chosen.updatedInput ? { _meta: { "orvlet/updatedInput": chosen.updatedInput } } : {}),
  };
}
