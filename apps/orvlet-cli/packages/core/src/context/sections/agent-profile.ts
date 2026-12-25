// ============================================================
// Agent Profile Section Builder (specs/agent-profiles.md)
// ============================================================

import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";
import { sanitizeMainAgentProfileInstructions } from "../../agent-profile/main-agent-profile.js";

export function buildAgentProfileSection(
  profile: { name: string; instructions: string } | undefined,
): ContextSection | null {
  if (!profile) return null;
  const text = sanitizeMainAgentProfileInstructions(profile.instructions);
  if (!text) return null;
  const content = `# Agent profile: ${profile.name}\n${text}`;
  return {
    name: "Agent Profile",
    source: "agent_profile",
    // System, not the meta-user context: the profile is the user's instruction for the whole task.
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
