import type { AgentProfile } from "./profile-types.js";

/** The built-in fork agent type (specs/forked-subagents.md "The built-in `fork` agent type"). */
export const FORK_AGENT_TYPE = "fork" as const;

/**
 * Starts from the task's whole conversation and prompt cache, runs in the background and reports
 * only its final message back (specs/forked-subagents.md).
 */
export function createBuiltInForkAgentProfile(): AgentProfile {
  return {
    name: FORK_AGENT_TYPE,
    description:
      "Forks you: starts with this whole conversation (and its prompt cache) to do a side task in the background, then reports only its result back, so its working steps never fill your context. Its prompt need not repeat what the conversation already says; just state the side task.",
    color: "purple",
    background: true,
    fork: true,
    injectAgentsMd: false,
    source: "built-in",
    systemPrompt: "",
    tools: ["*"],
  };
}

export function isBuiltInForkAgentProfile(profile: Pick<AgentProfile, "name" | "source">): boolean {
  return profile.name === FORK_AGENT_TYPE && profile.source === "built-in";
}
