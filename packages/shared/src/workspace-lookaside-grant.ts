import { findSecretSpans } from "./privacy-filter/secret-patterns.js";
import { findPersonalIdentifier } from "./memory-sensitive.js";
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
export interface WorkspaceLookasideGrant {
  workspacePath: string;
  enabled: boolean;
  consentEpoch: string;
  approvedText: string[];
}
/** Approval is explicit, with the existing local secret/identifier rules as an additional refusal. */
export function isApprovedLookasideText(text: string): boolean {
  return text.trim().length > 0 && text.length <= 65_536 && findSecretSpans(text).length === 0 && !findPersonalIdentifier(text);
}
/** Shared runtime validation for private settings, including the small worker bundle. */
export function isWorkspaceLookasideGrant(value: unknown): value is WorkspaceLookasideGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const grant = value as Record<string, unknown>;
  return Object.keys(grant).length === 4 && typeof grant.workspacePath === "string" &&
    grant.workspacePath.length > 0 && grant.workspacePath.length <= 4096 && typeof grant.enabled === "boolean" &&
    typeof grant.consentEpoch === "string" && grant.consentEpoch.length <= 128 && Array.isArray(grant.approvedText) &&
    grant.approvedText.length <= 8 && grant.approvedText.every((text) => typeof text === "string" && isApprovedLookasideText(text));
}
