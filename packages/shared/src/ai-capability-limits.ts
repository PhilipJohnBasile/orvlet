import type { AiCapabilities } from "./ai-participants.js";

/**
 * Whether an external AI may take a Room or Council seat (row 3229), read from its one capability
 * description, never from its name. A seat is a text turn in a shared transcript, reached through
 * the delegation path (a child task on that AI), and nobody runs tools in a Room by default: the
 * AI must stream text, take prompt input, and either be unable to call tools with reported capabilities. Relayed approvals cannot prove suppression of tools
 * that the agent executes without asking permission. The built-in agent's models already sit as
 * model participants, so a `history` input description is not an external seat.
 */
export function externalAgentRoomEligibility(
  capabilities: AiCapabilities,
): { eligible: true } | { eligible: false; reason: string } {
  if (!capabilities.streaming.text) {
    return { eligible: false, reason: "This AI does not stream text, so it cannot speak in a room transcript." };
  }
  if (capabilities.contextTransfer.input !== "prompt") {
    return { eligible: false, reason: "This AI takes the conversation as history, not as a prompt; its models sit as model participants instead." };
  }
  if (capabilities.source !== "reported" || capabilities.tools.calling !== "off") {
    return {
      eligible: false,
      reason: "This AI can use tools Orvlet cannot deny, and nobody runs tools in a Room by default.",
    };
  }
  return { eligible: true };
}

export interface AiLimit {
  capability: string;
  text: string;
}

function formatCapabilityWindowTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const divisor = tokens % (1024 * 1024) === 0 ? 1024 * 1024 : 1_000_000;
    const millions = tokens / divisor;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1).replace(/\.0$/u, "")}M window`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens % 1024 === 0 ? tokens / 1024 : Math.round(tokens / 1_000);
    return `${thousands}K window`;
  }
  return `${tokens} window`;
}

/**
 * Short capability phrases read from one `AiCapabilities` description and never from a provider or
 * agent name (specs/multi-ai-chat.md, "Capability description"). Shared by the unified AI picker
 * and the conversation header AI chip.
 */
export function aiCapabilitySummary(capabilities: AiCapabilities): string[] {
  const summary: string[] = [];
  if (capabilities.session.resume) summary.push("Resumes its session");
  if (capabilities.tools.orvletTools) summary.push("Tools");
  if (capabilities.turn.images) summary.push("Images");
  if (capabilities.streaming.reasoning && capabilities.contextTransfer.input === "history") {
    summary.push("Reasoning");
  }
  if (capabilities.approvals.kind === "relayed") summary.push("Asks for approval");
  if (capabilities.planning.structuredPlan) summary.push("Plans");
  if (capabilities.session.modelSwitch) summary.push("Model choice");
  if (typeof capabilities.contextWindow.tokens === "number" && capabilities.contextWindow.tokens > 0) {
    summary.push(formatCapabilityWindowTokens(capabilities.contextWindow.tokens));
  }
  return summary;
}

/** The stated policy for each capability this AI lacks (specs/multi-ai-chat.md, "Degradation policy"). */
export function aiLimits(capabilities: AiCapabilities): AiLimit[] {
  const limits: AiLimit[] = [];
  const add = (missing: boolean, capability: string, text: string) => {
    if (missing) limits.push({ capability, text });
  };
  add(!capabilities.session.resume, "session.resume",
    "Returning to this AI starts a new session with a bounded selection of the conversation.");
  add(!capabilities.session.fork, "session.fork", "A fork starts a new session with a bounded selection of the conversation.");
  add(!capabilities.session.modelSwitch, "session.modelSwitch", "This AI chooses its own model.");
  add(!capabilities.session.modeSwitch, "session.modeSwitch",
    "Orvlet's permission modes do not apply; this AI's own rules do.");
  add(!capabilities.turn.interrupt, "turn.interrupt", "Stop ends this AI's process; the turn cannot be interrupted.");
  add(!capabilities.turn.steer, "turn.steer", "Messages sent during a turn wait in the queue.");
  add(!capabilities.turn.images, "turn.images", "Images are refused before sending.");
  add(!capabilities.streaming.reasoning, "streaming.reasoning", "No reasoning trace; the AI answers directly.");
  add(capabilities.tools.calling === "off", "tools.calling",
    "This AI answers in text only and cannot change anything.");
  add(!capabilities.tools.orvletMcp, "tools.orvletMcp", "Orvlet's connectors are not offered to this AI.");
  add(capabilities.approvals.kind === "none", "approvals.kind",
    "No approval panel appears; this AI runs under its own rules.");
  add(!capabilities.planning.structuredPlan, "planning.structuredPlan", "Plans appear as ordinary text.");
  add(!capabilities.subagents.orvletChildren, "subagents.orvletChildren",
    "This AI cannot start Orvlet child tasks.");
  add(capabilities.contextTransfer.compaction === "none", "contextTransfer.compaction",
    "The conversation is not compacted; older messages leave the handoff first.");
  add(!capabilities.checkpoints.conversationRewind, "checkpoints.conversationRewind",
    "A rewind restores Orvlet's timeline and files; this AI gets a fresh selection.");
  add(capabilities.contextWindow.tokens === null, "contextWindow.tokens",
    "The context meter is hidden; handoffs use the default budget.");
  return limits;
}
