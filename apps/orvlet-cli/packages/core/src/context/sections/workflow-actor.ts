// ============================================================
// Workflow Actor Identity Section Builder
// ============================================================
//
// The identity section for the dynamic workflow agent (workflow child).
//
// It replaces the interactive Agent Identity ("You are an interactive Orvlet agent that helps
// users"), because a sub-agent's reader is a script, not a person. It does not replace the other
// sections: the safety notice and the `# Harness` block are reused verbatim from the identity, and
// memory, skills and project instructions are added by the builder as usual. The persona comes
// right after the opening line and before the contract: it is more specific than the general
// rules, but the opening line must come first.
//
// The tool surface is stated explicitly. An earlier persona described a sub-agent with no tools;
// when a real model was told to "ground every claim in something you read or ran" it had nothing
// to read or run and escalated with a placeholder. Each sub-agent has the full working tool set
// and returns text through the contract, so the evidence rules can rely on tool use.

import type { ContextSection, WorkflowActorContext } from "../types.js";
import { estimateTokens } from "../utils.js";
import { buildHarnessBlock, buildSecurityNotice } from "./identity.js";

/** The tool decides for itself: a word "what" plus a word "no", so the model doesn't have to guess. */
const TOOL_SURFACE =
  "You have the regular working tools — reading, searching, editing, running commands — plus `submit_result` and `escalate`. There is no tool that asks a person anything.";

/** Evidence criteria: cite what was read/run; when the material is referenced, cite the material; run it through and count when asked by name. */
const EVIDENCE_RULE =
  // "It’s about honesty, no scale —
  // The real plate agent takes a test document, once build replaced ask The whole set is named. add a pipe scale.
  "Ground every claim in something you read or ran in this session, or in the material the ask gave you, and say which. Cite code as `path:line`. A check counts as passed only if you executed it here; if you could not run it, report it as not run. Run the check an ask names rather than a faster substitute, and say exactly which command you ran.";

function buildWorkflowContract(): string {
  return [
    "# Working inside a workflow",
    `- ${TOOL_SURFACE}`,
    "- Each ask states what to do. When the ask carries a result schema, finish by calling `submit_result` with a conforming value; otherwise your final message is the result.",
    `- ${EVIDENCE_RULE}`,
    "- Report outcomes faithfully. If part of the task is impossible, out of scope, or contradicted by what you found, say so in the result instead of filling a field with a plausible guess. Never fake a passing result to satisfy an instruction.",
    "- When you are blocked by something outside your reach — a gate that cannot pass, instructions that contradict each other, a fact only the run's owner knows — call `escalate`. Questions written in prose reach nobody.",
    // Subagents do not publish artifacts directly (only scripts publish artifacts),
          // but when instructions specify an output path, subagents write files there and return paths in results.
    "- Do not write report or summary files on your own initiative; findings go in the result. When the ask names an output path, write exactly there and return that path in the result — the script publishes it to the user.",
  ].join("\n");
}

function buildWorkflowActorIdentityPrompt(actor: WorkflowActorContext): string {
  const name = actor.name?.trim();
  const named = name ? `, named "${name}"` : "";
  const opening = [
    `You are a subagent inside a dynamic workflow run${named}. A script created you and hands you work one ask at a time; the script — not a person — consumes what you return. There is no user in this conversation to talk to.`,
  ];
  const persona = actor.persona?.trim();
  // No more CLI prefix Go to the front ( You are Orvlet, an interactive coding agent"
  // The identity is wrong, so this is the case system The first line, no longer begins with the empty.
  const parts = [
    opening.join("\n"),
    ...(persona ? ["", persona] : []),
    "",
    buildSecurityNotice(),
    "",
    buildHarnessBlock(),
    "",
    buildWorkflowContract(),
  ];
  return parts.join("\n");
}

export function buildWorkflowActorIdentitySection(actor: WorkflowActorContext): ContextSection {
  const content = buildWorkflowActorIdentityPrompt(actor);
  return {
    name: "Workflow Actor Identity",
    source: "workflow_actor_identity",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
