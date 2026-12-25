// ============================================================
// Permission Broker Port - async client permission boundary
// ============================================================

import type { ApprovalReviewerApproval, ApprovalReviewerDenial } from "@orvlet/shared/approval-reviewer";
import type { PermissionDecision } from "../events/session.events.js";
import type { ModelToolSideEffectScope } from "../model/index.js";
import type { CollaborationMode, RiskLevel } from "./session.port.js";
import type { InteractionRequestOrigin, SessionId, ToolCallId, TraceId, TurnId } from "./shared.js";

export type PermissionRuleBehavior = "allow" | "deny" | "ask";

export interface PermissionRuleValue {
  toolName: string;
  ruleContent?: string;
  /**
   * Why the user made this rule (at most 300 characters). A deny rule's reason is sent to the model
   * ("Denied by your rule: …"); an ask rule's reason is shown in the prompt (specs/tool-approvals.md).
   */
  reason?: string;
  /**
   * The MCP tool definition an "always allow" rule was made for (specs/tool-approvals.md, "When an
   * always-allowed MCP tool changes"). An allow rule whose `hash` differs from the tool's current
   * definition no longer allows it; the next call asks and shows what changed.
   */
  toolDefinition?: PermissionRuleToolDefinition;
}

export interface PermissionRuleToolDefinition {
  /** sha256 (hex) of the tool's name, description and input schema. */
  hash: string;
  /** The description when the rule was made, at most TOOL_DEFINITION_DESCRIPTION_MAX_LENGTH characters. */
  description?: string;
  /** The input schema (canonical JSON) when the rule was made, at most TOOL_DEFINITION_SCHEMA_MAX_LENGTH characters. */
  inputSchema?: string;
  /**
   * sha256 (hex) of the command with arguments or the URL of the MCP server the rule was made for. A
   * rule whose `serverHash` differs from the server's current one is dropped (specs/tool-approvals.md,
   * "When the server behind an always-allowed tool changes"). Absent on rules made before it existed.
   */
  serverHash?: string;
}

export const TOOL_DEFINITION_DESCRIPTION_MAX_LENGTH = 2000;
export const TOOL_DEFINITION_SCHEMA_MAX_LENGTH = 8000;

/** Longest rule reason that is stored and shown. */
export const PERMISSION_RULE_REASON_MAX_LENGTH = 300;

export interface PermissionRuleset {
  version?: 1;
  allow?: PermissionRuleValue[];
  deny?: PermissionRuleValue[];
  ask?: PermissionRuleValue[];
  mode?: CollaborationMode;
  [key: string]: unknown;
}

export type PermissionUpdate = {
  type: "addRules";
  behavior: PermissionRuleBehavior;
  rules: PermissionRuleValue[];
};

// Changed reason: workflow refinement and plan component feedback —
// deny + reason is allowed to be upgraded to a real user message only when it carries a special source.
export type PermissionBrokerReasonSource = "plan_approval_feedback" | "workflow_refine_feedback";

/**
 * Narrows the option set a permission ask may offer. `no-always-allow` drops the
 * persistent project rule option: some tools carry different code on every call
 * (CreateWorkflow scripts), so "always allow" would permanently disable the gate
 * rather than remember a comparable decision. `session-always-allow` replaces the
 * persistent rule with a session-scoped one that lives only in the runtime's memory.
 */
/**
 * `secret-read` is the secret-file read prompt (specs/tool-approvals.md): Allow once, "Always allow
 * reading this file in this project" (a `SecretRead` rule for exactly that file) and Deny, never
 * Full access, and never answered by the approval reviewer.
 */
/**
 * `network-access` is the command sandbox's network allowlist ask (specs/command-sandbox.md): Allow
 * once, "Always allow <host> in this project" (an exact-host `NetworkAccess` rule) and Deny, never
 * Full access, and never answered by the approval reviewer.
 */
/**
 * `plugin-change` is the PluginManager install/enable/disable/remove ask
 * (specs/plugin-manager-tool.md): Allow once and Deny only, never an "always" rule, never Full
 * access, never answered by the approval reviewer or a PermissionRequest hook.
 *
 * `external-directory` is the outside-the-project ask (specs/tool-approvals.md, "Files outside the
 * project"): Allow once, "Allow <folder> for this task" (an in-memory `ExternalDirectory` grant),
 * "Allow <folder> for this project" (an `ExternalDirectory` allow rule) and Deny, never Full access,
 * and never answered by the approval reviewer.
 */
export type PermissionOptionsPolicy =
  | "no-always-allow"
  // An external agent that itself sent an allow_always/session option (row 3098): Allow once, Allow
  // always (the agent keeps that rule, Orvlet stores nothing) and Deny.
  | "agent-allow-always"
  | "session-always-allow"
  | "secret-read"
  | "network-access"
  // Computer Use app approvals of a session started from a paired phone (row 1936): Allow once, Allow
  // the app for 30 minutes (an in-memory grant that expires), Deny. No project rule is offered.
  | "timed-session-allow"
  // A step the safety reviewer may approve (row 1771: a click or typing on an external page): Allow once
  // and Deny only, no "always" rule; unlike "no-always-allow" it is not a reviewer hard limit.
  | "reviewed-step"
  | "plugin-change"
  // The artifact review pause (specs/review-feedback.md): Continue, or Request changes with text.
  | "artifact-review"
  | "external-directory"
  // Widening the command sandbox for one command or one turn (specs/request-permissions-tool.md):
  // Allow once and Deny only, never an "always" rule or Full access, never the approval reviewer.
  | "sandbox-escalation"
  // An account step in a web page (specs/browser-account-actions-v153-row-1374.md): Allow once and
  // Deny only, never a rule, a site grant, Full access or the approval reviewer.
  | "account-action";

export interface PermissionBrokerRequest {
  requestId: string;
  sessionId: SessionId;
  turnId?: TurnId;
  traceId: TraceId;
  toolCallId: ToolCallId;
  toolName: string;
  input: unknown;
  mode: CollaborationMode;
  ruleId: string;
  reason: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  suggestedPermissionUpdates?: PermissionUpdate[];
  optionsPolicy?: PermissionOptionsPolicy;
  /**
   * http(s) origin a per-task "Allow browser steps on <host>" option would cover. Computed by the
   * core for node_repl `js` cells it proves browser-only on that origin; absent otherwise. The
   * client answers with the option id only and can never supply this origin.
   */
  browserSiteOrigin?: string;
  /**
   * Set by the core only for a CreateWorkflow/AmendWorkflow confirmation asked while the task is in
   * Full access (not plan mode): the answer may then choose Full access for this run's workflow
   * actors (specs/dynamic-workflows.md, "Permission mode"). An answer choosing it for a request
   * without this flag is a denial.
   */
  workflowActorsFullAccessOffered?: boolean;
  requestedAt: Date;
  origin?: InteractionRequestOrigin;
  /** Digest of the request id, tool and arguments the user is shown; the answer is bound to it (specs/tool-approvals.md, row 1967). */
  actionDigest?: string;
}

/** The reason of the "Allow always" answer to an external agent's own option (row 3098). */
export const AGENT_ALLOW_ALWAYS_REASON = "Allowed always by the agent's own option";

/** Longest approval note kept (specs/app-ui-refresh-2026-10.md §9). */
export const APPROVAL_NOTE_MAX_CHARS = 500;

export interface PermissionBrokerResult {
  decision: PermissionDecision;
  reason?: string;
  /** V4 permission feedback must retain the provider-visible original; only the broker carries the result. */
  preserveReasonFormatting?: boolean;
  reasonSource?: PermissionBrokerReasonSource;
  /**
   * The user chose the Deny option of this request in Orvlet (specs/denied-action-retry.md).
   * Synthesized by the broker from the answer's option, never taken from a client payload; only
   * such a denial can be retried once.
   */
  deniedByUser?: true;
  modifiedInput?: unknown;
  permissionUpdates?: PermissionUpdate[];
  /**
   * Session-scoped grants ("Always allow in this session"). Applied to the runtime's
   * in-memory session ruleset only; never persisted with `permissionUpdates`. Synthesized
   * by the broker on the answer side because the wire option schema is strict.
   */
  sessionPermissionUpdates?: PermissionUpdate[];
  /**
   * Per-task site grant chosen explicitly by the user. The origin is copied from the request's
   * server-computed `browserSiteOrigin`; it is applied in memory only and never persisted.
   */
  sessionBrowserSiteGrant?: { origin: string };
  /**
   * "Always allow <site>" chosen explicitly by the user (row 1771): Browse is set to Always allow for the
   * site and its subdomains in Settings > Browser. Copied from the request's server-computed
   * `browserSiteOrigin`, never from the client.
   */
  browserSiteAlwaysAllow?: { origin: string };
  /**
   * Set only when the approval reviewer released the request through the interaction registry
   * (specs/approval-reviewer.md). Single-allow semantics; never permission updates or Full access.
   */
  reviewerApproval?: ApprovalReviewerApproval;
  /** Automatic refusal; never treated as the user's denial or eligible for a user retry grant. */
  reviewerDenial?: ApprovalReviewerDenial;
  /**
   * The user explicitly allowed Full access for the workflow actors of the run this confirmation
   * starts. Honored by the core only for a request that offered it; synthesized by the broker from
   * the answer's option id, never taken from a client payload.
   */
  workflowActorsFullAccess?: boolean;
  /**
   * The pattern the user chose for the "Always allow in this project" rule (specs/tool-approvals.md,
   * "Editable approval scope"). The core validates it against its own request and then stores
   * exactly this one rule instead of `permissionUpdates`; an invalid pattern stores nothing.
   */
  approvalScope?: { ruleContent: string };
  /**
   * "Request changes" on an artifact review pause (specs/review-feedback.md): the user's text. Set
   * by the broker only for an `ArtifactReview` request answered with typed text.
   */
  artifactReviewFeedback?: string;
  /**
   * A short note the user typed with an approval (specs/app-ui-refresh-2026-10.md §9). Set by the
   * broker only for an allow answer; the core shows it to the model with the tool result.
   */
  approvalNote?: string;
  /** Digest of the request this answer belongs to; the executor refuses an approval that does not match the call. */
  actionDigest?: string;
  resolvedAt?: Date;
}

export interface PermissionBrokerRequestOptions {
  /** When side effects are submitted, the answer takes only the single winner first; on failure the user's approval is retained and Hook no longer competes. */
  claimResponse?: () => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PermissionBrokerPort {
  /**
   * No one can answer an approval (a headless run): every request is denied. Policies that default
   * on for unattended runs read it (specs/web-domain-policy.md, "Fetch only seen URLs").
   */
  readonly unattended?: boolean;
  /**
   * The person chose Full access for this headless run on its command line (`--mode yolo`,
   * specs/headless-cli.md), so tools run without asking although nobody can answer. Requests that
   * still ask are denied, and the unattended push, merge and tag lock still applies.
   */
  readonly fullAccessChosen?: boolean;
  requestPermission(
    request: PermissionBrokerRequest,
    options?: PermissionBrokerRequestOptions,
  ): Promise<PermissionBrokerResult>;
  /**
   * The pre-emit takeover gate (specs/takeover-audit.md): resolves when the ask may be shown. While
   * the user holds control the Host answers after handback; a timeout refuses the step. Absent
   * where no takeover session exists, so the ask keeps the ordinary path.
   */
  takeoverGate?(request: {
    sessionId: string;
    requestId: string;
    toolName: string;
  }): Promise<{ proceed: boolean; reason?: string }>;
}
