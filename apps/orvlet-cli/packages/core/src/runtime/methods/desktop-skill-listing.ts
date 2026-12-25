// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { collectSkillsListingDelta } from "../../skills/live-listing-delta.js";
import type { ContextBuildResult } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

function useDeltas(runtime: AgentRuntimeInternal): boolean {
  return runtime.config.taskType === "interactive" && runtime.config.presentationSurface === "orvlet_desktop" &&
    !runtime.config.subagentContext && !runtime.config.workflowActor && runtime.config.skillInstructionsEnabled !== false;
}

/** Keep inline instructions in the prefix. The offered tool set determines the listing later. */
export function desktopContextPrefix(runtime: AgentRuntimeInternal, result: ContextBuildResult): ContextBuildResult {
  if (!useDeltas(runtime)) return result;
  const inline = runtime.skillInlineText;
  return {
    ...result,
    metaUserAttachments: result.metaUserAttachments.flatMap((attachment) =>
      attachment.source !== "skills_listing" ? [attachment] : inline ? [{ ...attachment, content: inline }] : []),
  };
}

export function desktopSkillListing(
  runtime: AgentRuntimeInternal,
  entries: readonly RuntimeMessageEntry[],
  tools: readonly { name: string }[],
) {
  // A compact or restricted context may deliberately omit skills, even with a populated catalog.
  if (!useDeltas(runtime) || !runtime.latestContextBuildResult?.metaUserAttachments.some(
    (attachment) => attachment.source === "skills_listing",
  )) return undefined;
  return collectSkillsListingDelta({
    entries, tools, outcome: runtime.skillLoadOutcome, metadataBudget: runtime.config.skillMetadataBudget,
  });
}
