// ============================================================
// Promoted Harness Section Builder (row 1596,
// specs/predictive-router-and-harness-rows1594-1596.md, "Product surface")
// ============================================================

import type { PromotedHarnessContext } from "@orvlet/contracts";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";
import { sanitizeWorkspaceInstructions } from "./workspace-instructions.js";

/**
 * The harness text the user promoted after diff review, as user-level guidance after the
 * workspace instructions. Absent unless a promotion is active and its file still matches.
 */
export function buildPromotedHarnessSection(harness: PromotedHarnessContext | undefined): ContextSection | null {
  if (!harness) return null;
  const text = sanitizeWorkspaceInstructions(harness.text);
  if (!text) return null;
  const content = `# Promoted harness (${harness.candidateId}, run ${harness.runId})\n${text}`;
  return {
    name: "Promoted Harness",
    source: "promoted_harness",
    injectionTarget: "meta_user",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
