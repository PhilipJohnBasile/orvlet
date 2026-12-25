// Main-agent profiles (specs/agent-profiles.md): resolves a profile id to the snapshot a session
// keeps, and merges it into the runtime's tool lists. A profile only narrows: the allowlist here is
// the runtime's tool visibility filter, never the permission service's approval list.

import {
  customMainAgentProfileName,
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS,
  mainAgentProfileSnapshotSchema,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  PLANNER_MAIN_AGENT_PROFILE_ID,
  REVIEWER_HIDDEN_TOOL_NAMES,
  REVIEWER_MAIN_AGENT_PROFILE_ID,
  type MainAgentProfileSnapshot,
} from "@orvlet/shared/agent-profiles";
import type { AgentProfile } from "../subagent/profile.js";

const REVIEWER_INSTRUCTIONS = [
  "You are working as a reviewer in this task.",
  "Read, search and run read-only commands to understand the code, then report findings: what is wrong or risky, where (file and line), why, and a suggested fix.",
  "Do not change files, create commits or run commands that modify the workspace; tools that could are not available and write commands are denied.",
  "If the user asks for a change, describe it precisely so they can apply it or start a task without the Reviewer profile.",
].join("\n");

const PLANNER_INSTRUCTIONS = [
  "You are working as a planner in this task.",
  "Investigate the codebase first, then propose a concrete, ordered plan: files to change, the change in each, risks, and how to verify it.",
  "Ask about unclear requirements before planning around them.",
].join("\n");

// The Orchestrator only routes (specs/agent-profiles.md, "Orchestrator"): instructions, nothing else.
const ORCHESTRATOR_INSTRUCTIONS = [
  "You are working as an orchestrator in this task. For every request, choose one route, then follow it.",
  'Start your answer with one line that names the route and why, for example: "Route: research workflow — the question needs current sources from the web."',
  "Routes:",
  "- Plain answer: a question you can answer from the conversation and general knowledge. Answer directly.",
  "- Direct work: one focused change or investigation in this project. Do it with your own tools.",
  "- Explore subagent: a broad question about this codebase. Use the Agent tool with the built-in Explore subagent, then answer from its report.",
  "- Research workflow: a question that needs sources from the web. Load the deep-research skill with the Skill tool and launch the workflow it describes with CreateWorkflow, as /research does.",
  "- Teamwork workflow: a change across several independent parts of the project. Load the teamwork skill with the Skill tool and launch the workflow it describes with CreateWorkflow, as /teamwork does.",
  "If a route's tools are not available (for example workflows are disabled or the Skill, CreateWorkflow or Agent tool is not offered), say so in the route line and use the best route that is available.",
  "Routing never changes permissions: never change the permission mode, never ask for Full access and never ask the user to let workflow agents act without asking. A workflow still needs the user's confirmation; describe what it will do and let the user decide.",
].join("\n");

export class MainAgentProfileNotFoundError extends Error {
  constructor(id: string) {
    super(`Agent profile ${id} was not found.`);
    this.name = "MainAgentProfileNotFoundError";
  }
}

/** Removes control characters other than tab and newline, trims and caps the instructions. */
export function sanitizeMainAgentProfileInstructions(text: string | undefined): string {
  if (typeof text !== "string") return "";
  let sanitized = "";
  for (const char of text.replace(/\r\n?/gu, "\n")) {
    const code = char.charCodeAt(0);
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) sanitized += char;
  }
  return sanitized.trim().slice(0, MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS);
}

function normalizeToolAllowlist(tools: readonly string[] | undefined): string[] | undefined {
  if (!tools || tools.length === 0 || tools.includes("*")) return undefined;
  return [...new Set(tools.map((tool) => tool.trim()).filter(Boolean))];
}

/**
 * The snapshot for a profile id, or null for `default` (no profile). `profiles` are the Markdown
 * profiles of the project and the user in load order (a later one of the same name wins).
 */
export function resolveMainAgentProfileSnapshot(
  id: string,
  profiles: readonly AgentProfile[],
): MainAgentProfileSnapshot | null {
  if (id === DEFAULT_MAIN_AGENT_PROFILE_ID) return null;
  if (id === REVIEWER_MAIN_AGENT_PROFILE_ID) {
    return {
      version: 1,
      id,
      name: "Reviewer",
      instructions: REVIEWER_INSTRUCTIONS,
      toolDisallowlist: [...REVIEWER_HIDDEN_TOOL_NAMES],
      readOnly: true,
      planOnStart: false,
    };
  }
  if (id === PLANNER_MAIN_AGENT_PROFILE_ID) {
    return {
      version: 1,
      id,
      name: "Planner",
      instructions: PLANNER_INSTRUCTIONS,
      toolDisallowlist: [],
      readOnly: false,
      planOnStart: true,
    };
  }
  if (id === ORCHESTRATOR_MAIN_AGENT_PROFILE_ID) {
    return {
      version: 1,
      id,
      name: "Orchestrator",
      instructions: ORCHESTRATOR_INSTRUCTIONS,
      toolDisallowlist: [],
      readOnly: false,
      planOnStart: false,
    };
  }
  const name = customMainAgentProfileName(id);
  const profile = name
    ? [...profiles]
        .reverse()
        .find((candidate) => candidate.name === name && candidate.source !== "built-in")
    : undefined;
  if (!profile) throw new MainAgentProfileNotFoundError(id);
  const toolAllowlist = normalizeToolAllowlist(profile.tools);
  return mainAgentProfileSnapshotSchema.parse({
    version: 1,
    id,
    name: profile.name.slice(0, 64),
    instructions: sanitizeMainAgentProfileInstructions(profile.systemPrompt),
    ...(toolAllowlist ? { toolAllowlist } : {}),
    toolDisallowlist: [...new Set(profile.disallowedTools ?? [])],
    readOnly: false,
    source: profile.source === "user" ? "user" : "project",
    ...(profile.pluginId ? { pluginId: profile.pluginId } : {}),
    // Only plan mode is honored: it restricts. Any other permission mode could widen and is ignored.
    planOnStart: profile.permissionMode === "plan",
    ...(profile.modelSelection ? { modelSelection: profile.modelSelection } : {}),
    ...(profile.generationDefaults ? { generationDefaults: profile.generationDefaults } : {}),
    ...(profile.promptProfile ? { promptProfile: profile.promptProfile } : {}),
    ...(profile.memory ? { memory: profile.memory } : {}),
    ...(profile.providerIsolation ? { providerIsolation: profile.providerIsolation } : {}),
    ...(profile.skills !== undefined
      ? {
          skills: [...new Set(profile.skills.map((skill) => skill.trim()).filter(Boolean))].slice(
            0,
            128,
          ),
        }
      : {}),
    ...(profile.advisorModel
      ? {
          advisorModel: {
            providerId: String(profile.advisorModel.providerId),
            modelId: String(profile.advisorModel.modelId),
          },
        }
      : {}),
    // Server names only; a list never adds a server and built-in servers are never hidden.
    ...(profile.mcpServers && profile.mcpServers.length > 0
      ? { mcpServers: [...new Set(profile.mcpServers)].slice(0, 64) }
      : {}),
  });
}


/**
 * Merges a profile into the session's tool lists: the allowlist is intersected (a profile can only
 * remove tools from an existing allowlist), the denylist is extended.
 */
export function applyMainAgentProfileToolLists(
  lists: { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] },
  snapshot: MainAgentProfileSnapshot,
): { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] } {
  const toolAllowlist =
    snapshot.toolAllowlist === undefined
      ? lists.toolAllowlist
      : lists.toolAllowlist === undefined
        ? snapshot.toolAllowlist
        : lists.toolAllowlist.filter((tool) => snapshot.toolAllowlist?.includes(tool));
  const toolDisallowlist = [
    ...new Set([...(lists.toolDisallowlist ?? []), ...snapshot.toolDisallowlist]),
  ];
  return {
    ...(toolAllowlist === undefined ? {} : { toolAllowlist }),
    ...(toolDisallowlist.length > 0 ? { toolDisallowlist } : {}),
  };
}

/**
 * Session control tools a child runtime needs to report back. They are registered only by their
 * own gates (subagent child, workflow submit/escalate ports), so keeping them in a narrowed
 * allowlist never widens what a child can do to the workspace.
 */
const CHILD_CONTROL_TOOL_NAMES = ["RespondToCoordinator", "submit_result", "escalate"] as const;

function effectiveAllowlist(list: readonly string[] | undefined): readonly string[] | undefined {
  if (list === undefined || list.includes("*")) return undefined;
  return list;
}

function normalizeToolName(toolName: string): string {
  return toolName === "web_search" ? "WebSearch" : toolName.trim();
}

/**
 * The parent session's tool lists are a ceiling for every child runtime (subagents and workflow
 * actors, specs/agent-profiles.md): the child's allowlist is intersected with the parent's, a child
 * without its own allowlist inherits the parent's, and the parent's hidden tools stay hidden.
 */
export function constrainChildToolListsToParent(
  parent: { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] },
  child: { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] },
): { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] } {
  const parentAllowlist = effectiveAllowlist(parent.toolAllowlist);
  const childAllowlist = effectiveAllowlist(child.toolAllowlist);
  let toolAllowlist: readonly string[] | undefined = childAllowlist;
  if (parentAllowlist !== undefined) {
    const allowed = new Set(parentAllowlist.map(normalizeToolName));
    const narrowed =
      childAllowlist === undefined
        ? [...parentAllowlist]
        : childAllowlist.filter((tool) => allowed.has(normalizeToolName(tool)));
    toolAllowlist = [...new Set([...narrowed, ...CHILD_CONTROL_TOOL_NAMES])];
  }
  const toolDisallowlist = [
    ...new Set([...(parent.toolDisallowlist ?? []), ...(child.toolDisallowlist ?? [])]),
  ];
  return {
    ...(toolAllowlist === undefined ? {} : { toolAllowlist }),
    ...(toolDisallowlist.length > 0 ? { toolDisallowlist } : {}),
  };
}
