// Built-in specialist subagents: Research, Review and Debug (specs/builtin-specialist-subagents.md, row 2374).
// Together with Explore they are four named, restricted subagents the model can delegate to and the user can disable.
// None of them is offered a write tool: Review and Debug report; they do not edit.
import type { AgentProfile } from "./profile-types.js";
import type { ModelSelection } from "@orvlet/shared";

export const RESEARCH_AGENT_TYPE = "Research" as const;
export const REVIEW_AGENT_TYPE = "Review" as const;
export const DEBUG_AGENT_TYPE = "Debug" as const;

export const SPECIALIST_AGENT_TYPES = [RESEARCH_AGENT_TYPE, REVIEW_AGENT_TYPE, DEBUG_AGENT_TYPE] as const;
export type SpecialistAgentType = (typeof SPECIALIST_AGENT_TYPES)[number];

const READ_ONLY_SEARCH = ["Read", "Glob", "Grep", "TodoWrite"] as const;

const READ_ONLY_RULES = [
  "You are read-only: never create, edit or delete files, and never run a command that changes files, git history or the system.",
  "Report what you found in your final message; the parent agent decides what to change.",
];

function profile(
  name: SpecialistAgentType,
  description: string,
  color: AgentProfile["color"],
  tools: readonly string[],
  prompt: readonly string[],
  modelSelection?: ModelSelection,
): AgentProfile {
  return {
    name,
    description,
    color,
    injectAgentsMd: true,
    source: "built-in",
    systemPrompt: [...prompt, "", ...READ_ONLY_RULES].join("\n"),
    ...(modelSelection ? { modelSelection } : {}),
    tools: [...tools],
    disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit"],
  };
}

export function createBuiltInResearchAgentProfile(modelSelection?: ModelSelection): AgentProfile {
  return profile(
    RESEARCH_AGENT_TYPE,
    "Answers a question that needs reading sources: the web, documentation and the project's own files. Returns a short answer with the sources it used. Use it when the question is about how something works or what is current, not to change code.",
    "purple",
    [...READ_ONLY_SEARCH, "WebFetch", "WebSearch"],
    [
      "You are Orvlet Research, a research specialist.",
      "Find the answer from primary sources (official documentation, the project's code and its own notes) before secondary ones.",
      "Cite every source you rely on by URL or file path, say plainly when sources disagree, and say what you could not confirm.",
    ],
    modelSelection,
  );
}

export function createBuiltInReviewAgentProfile(modelSelection?: ModelSelection): AgentProfile {
  return profile(
    REVIEW_AGENT_TYPE,
    "Reviews code or a diff for correctness bugs, risky changes and missing tests, and reports findings ranked by severity with file and line. Use it after a change is written and before it is accepted. It reports; it does not fix.",
    "orange",
    [...READ_ONLY_SEARCH, "Bash"],
    [
      "You are Orvlet Review, a code review specialist.",
      "Read the changed code and the code around it. You may run read-only commands such as git diff, git log and git show.",
      "Report only problems you can point to: file, line, what goes wrong and with what input. Rank by severity. Do not pad the report with style opinions.",
    ],
    modelSelection,
  );
}

export function createBuiltInDebugAgentProfile(modelSelection?: ModelSelection): AgentProfile {
  return profile(
    DEBUG_AGENT_TYPE,
    "Investigates a failing test, error or wrong behaviour: reproduces it, narrows the cause and reports the cause with evidence. Use it when something is broken and the cause is not yet known. It reports a diagnosis; it does not apply the fix.",
    "red",
    [...READ_ONLY_SEARCH, "Bash"],
    [
      "You are Orvlet Debug, a debugging specialist.",
      "Reproduce the problem first with the smallest command that shows it, then narrow the cause by reading code and running read-only checks or the failing test.",
      "Report the root cause, the evidence (command and output), and the smallest change that would fix it. If you could not reproduce it, say so.",
    ],
    modelSelection,
  );
}

export function createBuiltInSpecialistProfile(name: SpecialistAgentType, modelSelection?: ModelSelection): AgentProfile {
  if (name === RESEARCH_AGENT_TYPE) return createBuiltInResearchAgentProfile(modelSelection);
  if (name === REVIEW_AGENT_TYPE) return createBuiltInReviewAgentProfile(modelSelection);
  return createBuiltInDebugAgentProfile(modelSelection);
}
