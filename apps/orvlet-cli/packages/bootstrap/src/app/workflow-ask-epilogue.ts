// ============================================================
// Dynamic workflow ask: quality epilogue
// ============================================================
//
// Kept separate from workflow-driver.ts, which is already at its max-lines limit. This module is
// pure text plus schema inspection and has nothing to do with the driver state machine.
//
// Background: the evidence rules below once assumed a sub-agent without tools, and a real model
// told to cite what it read or ran had nothing to cite, so it escalated with a placeholder. Every
// sub-agent now has the full working tool set and returns text at the end, so the rules can
// demand evidence from tool use.

/**
 * Quality note appended to each ask: the content standard for results (cite evidence, separate
 * what was run from what is believed, say plainly what could not be done, escalate when blocked).
 * It is appended to both typed and untyped asks; for typed asks it follows the schema, and when the
 * schema's top-level properties include `evidence` or `confidence` the note refers to those fields
 * by name.
 * Format (this is a contract): two blank lines, a separator line, a title line, then bullets.
 */
export function qualityEpilogue(schema: unknown): string {
  const fields = topLevelSchemaProperties(schema);
  return [
    "",
    "",
    "---",
    "Standard for this result:",
    "- Every finding cites what you read or ran: path and line for code; the exact command and its output for a check; the part of the ask for material the ask itself gave you.",
    "- A check counts as passed only if you ran it during this ask. Otherwise report it as not run.",
    // Sub-agents tend to take the fastest path to "tests passed": the ask names the whole suite and
    // they run one file, or the ask names e2e and they run a build. This rule makes them report the
    // substitute as what it is.
    "- Run the check the ask names, at the scale it names. A narrower or faster substitute — one test file for the suite, a build for the tests — is reported as what it is, never as the ask's check; say the exact command you ran.",
    "- Anything you could not do, verify, or find is stated as such — never filled with a plausible guess.",
    ...(fields.has("evidence") ? ["- Put each finding's citation in its `evidence` field."] : []),
    ...(fields.has("confidence")
      ? ["- Rate `confidence` honestly; a low value with a reason beats a confident guess."]
      : []),
    "- If you are blocked by something outside your reach, call `escalate` instead of inventing a value.",
  ].join("\n");
}

/** The set of top-level `properties` keys of a schema; empty for a non-object schema or when absent. */
function topLevelSchemaProperties(schema: unknown): Set<string> {
  if (typeof schema !== "object" || schema === null) return new Set();
  const properties = (schema as { properties?: unknown }).properties;
  if (typeof properties !== "object" || properties === null) return new Set();
  return new Set(Object.keys(properties as Record<string, unknown>));
}
