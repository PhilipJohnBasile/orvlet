import { resolve } from "node:path";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, type ModelToolContract } from "@orvlet/contracts";
import { isRuntimeAttachmentEntry, systemReminderAttachmentEntry } from "../agent/message-history.js";
import type { AgentRuntimeInternal } from "../runtime/internal.js";
import type { RegularTurnLoopState } from "../runtime/methods/turn-loop-state.js";
import { appendTurnRequestEntries } from "../runtime/methods/turn-output-token-continuation.js";
import { resolveRuntimePromptProfile } from "../runtime/helpers/prompt-profile.js";
import type { ToolSequencePort } from "../tool/sequence-port.js";
import { webFetchReceiptsForSessions } from "../tool/handlers/webfetch-receipts.js";
import { researchPageText } from "./research.js";
import { hasLegacyInterview } from "./legacy.js";
import { interviewJournal } from "./journal.js";
import { GOAL_FILE, ProjectInterviewGuard } from "./guard.js";

const owners = new WeakMap<object, ProjectInterviewGuard>();
const failed = new WeakSet<object>();
const initialized = new WeakMap<object, string>();

function isChildRuntime({ subagentContext, workflowActor, taskType }: AgentRuntimeInternal["config"]): boolean {
  return Boolean(subagentContext || workflowActor) ||
    taskType === "subagent_child" || taskType === "workflow_child" || taskType === "nested_workflow_child";
}

export function clearProjectInterview(runtime: object): void {
  owners.get(runtime)?.dispose();
  owners.delete(runtime);
  initialized.delete(runtime);
}

/** Conservative admission: ambiguous requests remain with ordinary skill routing. */
export function isNewProjectIdea(input: string): boolean {
  const creation = /\b(?:I want to|I'd like to|help me|let'?s)\s+(?:build|create|start|make)\b/iu.exec(input);
  return Boolean(creation) && !/\bcheck\b/iu.test(input.slice(0, creation?.index ?? 0))
    && !/^#{1,3}\s/mu.test(input)
    && /\b(?:app|application|product|project|tool)\b/iu.test(input)
    && !/\b(?:skip|without|no)\s+(?:the\s+)?(?:interview|design gate)|\b(?:fix|debug|review|rename|typo)\b/iu.test(input);
}

export async function projectInterviewTools(
  runtime: AgentRuntimeInternal, state: RegularTurnLoopState, tools: ModelToolContract[],
): Promise<ModelToolContract[]> {
  if (isChildRuntime(runtime.config)) return tools;
  if (initialized.get(runtime) !== String(state.turnId)) {
    clearProjectInterview(runtime);
    initialized.set(runtime, String(state.turnId));
    failed.add(runtime);
    const journal = await interviewJournal(runtime);
    const root = runtime.config.workingDirectory ?? runtime.workspaceRoot;
    const port = runtime.fileSystemPort;
    const createOwner = () => {
      if (!journal || !port) throw new Error("Project interview: durable session storage and filesystem are required.");
      const owner = new ProjectInterviewGuard(String(state.turnId), root, async () =>
        (await port.readTextFile({ path: resolve(root, GOAL_FILE), maxBytes: 256 * 1024 }, { signal: state.turnAbortSignal })).content,
        state.input, snapshot => journal.save(snapshot, () => {
          if (!owner.isLive || owners.get(runtime) !== owner || initialized.get(runtime) !== String(state.turnId) || state.turnAbortSignal?.aborted)
            throw new Error("Project interview: stale turn cannot checkpoint progress.");
        }), (input, output) => researchPageText(input, output, webFetchReceiptsForSessions([runtime.sessionId])));
      owners.set(runtime, owner);
      return owner;
    };
    if (journal?.state) {
      const owner = createOwner();
      try { await owner.restore(journal.state); } catch (error) { owner.dispose(); throw error; }
    }
    if (!journal?.state && await hasLegacyInterview(runtime, root))
      throw new Error("Project interview: this legacy session has no durable confirmation history. Automatic continuation and activation are blocked; preserve the draft for manual review.");
    const config = runtime.config;
    const profile = resolveRuntimePromptProfile(runtime, state.model);
    const skills = runtime.skillLoadOutcome?.skills ?? [];
    const official = ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions", "writing-specs", "brainstorming"].every(name => skills.some(skill =>
      skill.name === name && skill.qualifiedName === `orvlet-guide:${name}` && skill.pluginId === `orvlet-guide@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`));
    const required = ["Skill", "AskUserQuestion", "SpecCreate", "Read", "Write", "SpecEditFrontmatter"];
    if (!journal?.state && config.designGateEnabled !== false && config.skillInstructionsEnabled !== false &&
      !config.systemPrompt?.trim() &&
      !state.automationId && !state.turnTraceContext.queryId?.startsWith("automation-") && profile === "full" &&
      official && required.every(name => tools.some(tool => tool.name === name)) &&
      isNewProjectIdea(state.input) && runtime.fileSystemPort) {
      let empty = false;
      try {
        const directory = await runtime.fileSystemPort.listDirectory({ path: root, trace: state.turnTraceContext }, { signal: state.turnAbortSignal });
        empty = directory.entries.every(entry => entry.name === ".orvlet" || entry.name === ".git");
      } catch (error) {
        if (state.turnAbortSignal?.aborted) throw error;
        runtime.logger?.debug("Project interview admission could not establish an empty workspace", { event: "project_interview.admission_unavailable" });
      }
      if (empty) await createOwner().checkpoint();
    }
    failed.delete(runtime);
  }
  if (failed.has(runtime)) throw new Error("Project interview: durable admission failed; retry in a new turn.");
  const owner = owners.get(runtime);
  if (!owner) return tools;
  if (!owner.isLive) throw new Error("Project interview: failed durable admission cannot release tool restrictions.");
  if (owner.stage === "done") return tools;
  const retained = state.turnRequestState.entries.some(entry => isRuntimeAttachmentEntry(entry) && entry.metadata.source === "project_interview" && entry.content === owner.instruction());
  const projection = owner.projection(!retained);
  if (projection) appendTurnRequestEntries(state.turnRequestState, [systemReminderAttachmentEntry("project_interview", projection)]);
  return tools.filter(tool => owner.tools().includes(tool.name));
}

export function projectInterviewSequencePort(runtime: AgentRuntimeInternal): ToolSequencePort {
  return { admit: async (call, turnId) => {
    if (isChildRuntime(runtime.config)) return undefined;
    if (failed.has(runtime)) throw new Error("Project interview: durable admission failed.");
    const owner = owners.get(runtime);
    if (owner) return owner.admit(call.name, call.input, turnId);
    const journal = await interviewJournal(runtime);
    if (journal?.state && journal.state.stage !== "done") throw new Error("Project interview: initialize the current turn before admitting tools.");
    return undefined;
  } };
}

export function continueProjectInterview(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): boolean {
  const owner = owners.get(runtime);
  if (owner?.turnId !== String(state.turnId) || !owner.continueAfterEarlyStop()) return false;
  appendTurnRequestEntries(state.turnRequestState, [systemReminderAttachmentEntry("project_interview", `The interview is incomplete. ${owner.instruction()}`)]);
  return true;
}


/** Request an admitted action, never authority to execute it. Side model calls retain auto choice. */
export function projectInterviewToolChoice(runtime: object, turnId: string | undefined, tools: readonly ModelToolContract[]): "required" | undefined {
  const owner = owners.get(runtime);
  if (!owner?.active || owner.turnId !== turnId) return undefined;
  const allowed = owner.tools();
  return tools.length > 0 && tools.every(tool => allowed.includes(tool.name)) ? "required" : undefined;
}
