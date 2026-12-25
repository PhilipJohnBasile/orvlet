import { createHash } from "node:crypto";
import type { Logger, WorkspaceHookReasonCode } from "@orvlet/contracts";

export type WorkspaceHookTelemetryEvent =
  | "workspace_hook.feature_disabled"
  | "workspace_hook.review_request_created"
  | "workspace_hook.trust_selected"
  | "workspace_hook.review_timeout"
  | "workspace_hook.review_superseded"
  | "workspace_hook.snapshot_mismatch"
  | "workspace_hook.policy_blocked"
  | "workspace_hook.trust_store_failure"
  | "workspace_hook.toggle_failure"
  | "workspace_hook.config_rebuild_failure"
  // Revoke-specific observations are required: when checking the "cancelling background panel fails" case, you must be able to judge from the log
  // Whether the revocation succeeded; subsequent failures are classified as either revocation or authorization, otherwise diagnosis is slow.
  | "workspace_hook.revoked"
  | "workspace_hook.stale_response";

export interface WorkspaceHookTelemetryFields {
  workspaceIdentity?: string;
  bundleDigest?: string;
  declarationDigest?: string;
  reasonCode?: WorkspaceHookReasonCode;
  source?: string;
  action?: string;
  generation?: number;
  /**
   * The caller must supply errorMessage: otherwise, when the original error is emitted during silent abandonment,
   * only reasonCode remains in the journal, and the real cause cannot be checked.
   * The field carries only short error messages, never command, script content, or Trust payload.
   */
  errorMessage?: string;
  /**
   * Trust diagnostic counts: when the store writes fewer records than were requested/selected, decisionAccepted
   * being false is not a bug; the journal cannot determine whether the request carried fewer items or records were lost during write.
   *
   * requestItemCount / requestEnabledCount record the actual number of items carried by the audit request;
   * grantedRecordCount records the number of records actually written this time. The difference between the three is not due to silent loss.
   */
  requestItemCount?: number;
  requestEnabledCount?: number;
  grantedRecordCount?: number;
  /** The number of revoke claims rejected (separate from grantedRecordCount to avoid confusion). */
  revokedCount?: number;
}

const MAX_TELEMETRY_ERROR_MESSAGE_LENGTH = 300;

/**
 * Workspace Hook telemetry reuses the existing Logger port.
 * It sends stability reason, generation, and summary; it does not send commands, script content, routes, or Trust payload.
 */
export function emitWorkspaceHookTelemetry(
  logger: Logger | undefined,
  event: WorkspaceHookTelemetryEvent,
  fields: WorkspaceHookTelemetryFields = {},
): void {
  if (!logger) return;
  logger.info("Workspace Hook Trust telemetry", {
    event,
    module: "workspace_hook_trust",
    ...(fields.workspaceIdentity
      ? { workspaceIdentityDigest: workspaceIdentitySummary(fields.workspaceIdentity) }
      : {}),
    ...(fields.bundleDigest ? { bundleDigest: digestSummary(fields.bundleDigest) } : {}),
    ...(fields.declarationDigest
      ? { declarationDigest: digestSummary(fields.declarationDigest) }
      : {}),
    ...(fields.reasonCode ? { reasonCode: fields.reasonCode } : {}),
    ...(fields.source ? { source: fields.source } : {}),
    ...(fields.action ? { action: fields.action } : {}),
    ...(fields.generation === undefined ? {} : { generation: fields.generation }),
    ...(fields.errorMessage
      ? { errorMessage: fields.errorMessage.slice(0, MAX_TELEMETRY_ERROR_MESSAGE_LENGTH) }
      : {}),
    ...(fields.requestItemCount === undefined ? {} : { requestItemCount: fields.requestItemCount }),
    ...(fields.requestEnabledCount === undefined
      ? {}
      : { requestEnabledCount: fields.requestEnabledCount }),
    ...(fields.grantedRecordCount === undefined
      ? {}
      : { grantedRecordCount: fields.grantedRecordCount }),
    ...(fields.revokedCount === undefined ? {} : { revokedCount: fields.revokedCount }),
  });
}

export function digestSummary(value: string): string {
  return value.length <= 12 ? value : value.slice(0, 12);
}

/**
 * Short SHA-256 digest of workspace identity.
 *
 * This identity is the absolute path; explicit request telemetry does not upload
 * the complete workspace path, does not record the source path. Any text entering telemetry
 * (the field is an error message) must be de-identified before relying on downstream filters.
 */
export function workspaceIdentitySummary(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}
