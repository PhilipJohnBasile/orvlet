// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Forge MR/PR lifecycle extensions exposed through IGitService (specs/forge-files-worktree-dx.md).
import type {
  ForgeAcknowledgement,
  ForgeResolveDiscussionRequest,
  ForgeResult,
  ForgeRevertPullRequestRequest,
  ForgeSetAllowCollaborationRequest,
} from "@orvlet/shared";

export interface IGitForgeLifecycleService {
  forgeRevertPullRequest(params: ForgeRevertPullRequestRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeResolveDiscussion(params: ForgeResolveDiscussionRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  forgeSetAllowCollaboration(params: ForgeSetAllowCollaborationRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
}
