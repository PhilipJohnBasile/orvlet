// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Consented guardian and learner profiles (specs/guardian-learner-profiles.md, row 1513). The Local
// Host of the learner's Mac owns the enrollment and the policy; the guardian acts only through the
// LAN member relay as the one guardian reference of the link.
import { ServiceChannels, type LanMemberAnswer, type LanMemberRequest } from "@orvlet/shared";
import type { GuardianEnrollment, GuardianNotice, GuardianPolicy, GuardianUnlinkNotice } from "@orvlet/shared/guardian-policy";
import { createServiceDescriptor } from "../descriptors.js";

export interface GuardianStateView {
  enrollment: GuardianEnrollment | null;
  /** The policy that applies now (null unless both people accepted the link). */
  active: GuardianPolicy | null;
  policy: GuardianPolicy;
  /** The policy in plain words, for the learner to see at any time. */
  lines: string[];
  notices: GuardianNotice[];
  /** The relay reference of the guardian of this link. */
  guardianRef: string | null;
  /** What the guardian can and cannot see or change, shown before and after linking. */
  scope: { canChange: string[]; neverSees: string[] };
}

export interface IGuardianService {
  getState(): Promise<GuardianStateView>;
  /** The learner creates a link for a named guardian; it applies only after the guardian accepts. */
  createLink(params: { learnerName: string; guardianName: string; unlinkNotice: GuardianUnlinkNotice }): Promise<GuardianStateView>;
  /** The learner ends the link. Controls stop at once; the guardian is told only if the link says so. */
  unlink(): Promise<{ state: GuardianStateView; revoke: string[]; notify: string[] }>;
  /** A request from the guardian's client, relayed by this window. */
  handleMember(request: LanMemberRequest): Promise<LanMemberAnswer>;
}

export const IGuardianService = createServiceDescriptor<IGuardianService>(ServiceChannels.Guardian);
