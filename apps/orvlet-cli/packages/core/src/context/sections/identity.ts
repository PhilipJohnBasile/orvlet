// ============================================================
// Identity Section Builder
// ============================================================

import type { ContextSection } from "../types.js";
import type { OutputStylePromptConfig } from "../types.js";
import { estimateTokens } from "../utils.js";

const SECURITY_NOTICE =
  "SECURITY POLICY: Support defensive security, education, CTF exercises, and explicitly authorized assessments. Decline requests for malware, denial-of-service, unauthorized intrusion, supply-chain attacks, or malicious evasion. Require clear authorization context before helping with dual-use offensive tooling.";

/** Safety IMPORTANT line: the interactive identity and the workflow agent identity are shared, literally the same. */
export function buildSecurityNotice(): string {
  return SECURITY_NOTICE;
}

/**
 * `# Harness` block: stable operation is restricted; the output style is not included and can be replaced by coding instructions.
 * The workflow actor (sections/workflow-actor.ts) is reused word for word.
 */
export function buildHarnessBlock(): string {
  return [
    "# Harness",
    "- Plain text responses render as GitHub-flavored Markdown in the user's interface.",
    "- Every tool call is governed by the active permission mode; when a call is declined, respect the decision and adapt rather than repeating the same call.",
    "- Mid-conversation system messages carry authoritative runtime updates or rule reminders, distinct from tool output. Hook messages reflect user-configured policies.",
    "- Choose built-in file and search tools over shell commands whenever they fit, and batch independent calls together in a single turn.",
    "- Format code references as `file_path:line_number` so the interface can open them directly.",
  ].join("\n");
}

function buildIdentityPrompt(outputStyle?: OutputStylePromptConfig): string {
  const intro = outputStyle
    ? "You respond to the user according to the active Output Style below while using Orvlet's tools and instructions."
    : "You are an interactive Orvlet agent that helps users with software engineering tasks.";

  const identityLines = ["", intro, "", SECURITY_NOTICE].join("\n");

  return [identityLines, "", buildHarnessBlock()].join("\n");
}

export function buildIdentitySection(outputStyle?: OutputStylePromptConfig): ContextSection {
  const content = buildIdentityPrompt(outputStyle);

  return {
    name: "Agent Identity",
    source: "identity",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
