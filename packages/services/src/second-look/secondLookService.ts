// Local Host side of Second look (specs/second-look.md, "Host, setting and note"): the per-project
// setting, the after-turn hook on the task index's terminal events, the reviewer on the user's chosen
// model through the workspace agent (no tools), and at most one note per task for the composer.
import { readFile, rename, writeFile } from "node:fs/promises";
import { Emitter, type Event } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity, type ModelSelection, type OrvletMessageWithParts } from "@orvlet/shared";
import { ISecondLookService, type SecondLookNoteView, type SecondLookState, type SecondOpinionView } from "./secondLookContract.js";
import { checkTurnAgainstGoal, isDemoted, isDifferentFamily, modelFamily, passRate, type CheckerStats } from "./secondOpinion.js";
import type { OrvletTaskIndexTerminalEvent } from "../orvlet-agent/orvletTaskIndexSyncer.js";
import { agentTarget, createWorkspaceCompletion, projectKey, type HistoryAgent, type ProjectTarget } from "../memory/projectHistoryHost.js";
import { createSecondLookController, deriveSecondLookTurn } from "./secondLook.js";

export { ISecondLookService } from "./secondLookContract.js";
export type { SecondLookNoteView, SecondLookState, SecondOpinionView } from "./secondLookContract.js";

const CHILD_KINDS = new Set(["workflow_child", "subagent_child", "nested_workflow_child", "selection_side_chat"]);

type SettingsFile = {
  version: 1;
  enabled: Record<string, true>;
  opinion?: Record<string, true>;
  checkerStats?: Record<string, CheckerStats>;
  /** The checker the user chose per project (row 2783); absent means the preferred model. */
  checkerModel?: Record<string, ModelSelection>;
};

function isRemote(target: OrvletTaskIndexTerminalEvent["target"]): boolean {
  const identity = target.workspaceIdentity?.trim();
  return Boolean(target.remoteSessionId || (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))));
}

function userText(message: OrvletMessageWithParts): string {
  return message.parts
    .map((part) => (part.type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
    .join("\n")
    .trim();
}

export type SecondLookServiceImpl = ISecondLookService & { whenIdle(): Promise<void>; disposeAll(): void };

export function createSecondLookService(options: {
  settingsPath: string;
  terminalEvents: Event<OrvletTaskIndexTerminalEvent>;
  agent: HistoryAgent;
  readSelection: () => Promise<ModelSelection | null | undefined>;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
  now?: () => number;
}): SecondLookServiceImpl {
  const now = options.now ?? Date.now;
  const emitter = new Emitter<SecondLookState>();
  const notes = new Map<string, SecondLookNoteView>();
  const opinions = new Map<string, SecondOpinionView>();
  let enabled = new Set<string>();
  let opinionEnabled = new Set<string>();
  let checkerStats: Record<string, CheckerStats> = {};
  let checkerModels: Record<string, ModelSelection> = {};
  let loaded: Promise<void> | null = null;
  const pending = new Set<Promise<unknown>>();
  const state = (): SecondLookState => ({ notes: [...notes.values()].map((note) => ({ ...note })), opinions: [...opinions.values()].map((opinion) => ({ ...opinion, disagreements: [...opinion.disagreements] })) });
  const fire = () => emitter.fire(state());

  function load(): Promise<void> {
    loaded ??= readFile(options.settingsPath, "utf8").then(
      (raw) => {
        const parsed = JSON.parse(raw) as Partial<SettingsFile>;
        enabled = new Set(Object.keys(parsed.enabled ?? {}));
        opinionEnabled = new Set(Object.keys(parsed.opinion ?? {}));
        checkerStats = parsed.checkerStats ?? {};
        checkerModels = parsed.checkerModel ?? {};
      },
      () => undefined,
    );
    return loaded;
  }

  async function save(): Promise<void> {
    const file: SettingsFile = {
      version: 1,
      enabled: Object.fromEntries([...enabled].map((key) => [key, true as const])),
      opinion: Object.fromEntries([...opinionEnabled].map((key) => [key, true as const])),
      checkerStats,
      ...(Object.keys(checkerModels).length > 0 ? { checkerModel: checkerModels } : {}),
    };
    const temporary = `${options.settingsPath}.tmp`;
    await writeFile(temporary, JSON.stringify(file, null, 2), { mode: 0o600 });
    await rename(temporary, options.settingsPath);
  }

  // One controller per project, each bound to that project's agent and model.
  const controllers = new Map<string, ReturnType<typeof createSecondLookController>>();
  const completions = new Map<string, ReturnType<typeof createWorkspaceCompletion>>();
  // The checker uses the model the user chose for this project; it may be from another vendor than
  // the working model. Without a choice the project's preferred model is used (row 2783).
  const opinionCompletions = new Map<string, ReturnType<typeof createWorkspaceCompletion>>();
  function controllerFor(target: ProjectTarget) {
    const key = projectKey(target);
    let controller = controllers.get(key);
    if (!controller) {
      const complete = createWorkspaceCompletion({
        agent: options.agent,
        target,
        readSelection: options.readSelection,
        querySource: "second-look",
        requestTimeoutMs: 180_000,
      });
      completions.set(key, complete);
      controller = createSecondLookController({
        isEnabled: (workspaceKey) => enabled.has(workspaceKey),
        complete: async (request) => {
          const result = await complete({ ...request, maxOutputTokens: 400 });
          return { text: result.text, attemptedToolCall: result.attemptedToolCall, ...(result.usage ? { usage: result.usage } : {}) };
        },
        onNote: () => undefined,
      });
      controllers.set(key, controller);
    }
    return controller;
  }

  /** Runs the checker on the finished turn and keeps at most one opinion per task. */
  async function secondOpinion(
    projectTarget: ProjectTarget,
    turn: ReturnType<typeof deriveSecondLookTurn>,
    workingModel: string | null,
  ): Promise<void> {
    const key = projectKey(projectTarget);
    let complete = opinionCompletions.get(key);
    if (!complete) {
      complete = createWorkspaceCompletion({
        agent: options.agent,
        target: agentTarget(projectTarget),
        readSelection: async () => checkerModels[key] ?? options.readSelection(),
        querySource: "second-opinion",
        requestTimeoutMs: 180_000,
      });
      opinionCompletions.set(key, complete);
    }
    const selection = checkerModels[key] ?? (await options.readSelection());
    if (!complete || !selection) return;
    const result = await checkTurnAgainstGoal(turn, async (request) => {
      const reply = await complete({ ...request, maxOutputTokens: 500 });
      return { text: reply.text, attemptedToolCall: reply.attemptedToolCall, ...(reply.usage ? { usage: reply.usage } : {}) };
    });
    const had = opinions.delete(turn.taskId);
    if (!opinionEnabled.has(key)) {
      if (had) fire();
      return;
    }
    if (!result || result.refusedToolCall) {
      if (result?.refusedToolCall) options.logger?.warn("Second opinion refused a reply that asked for a tool", { taskId: turn.taskId });
      if (had) fire();
      return;
    }
    const stats = checkerStats[key] ?? { useful: 0, falseAlarms: 0 };
    const checkerFamily = modelFamily(selection.modelId);
    const workingFamily = modelFamily(workingModel);
    if (!result.agrees) {
      opinions.set(turn.taskId, {
        id: result.id,
        taskId: turn.taskId,
        workspaceKey: key,
        turnId: turn.turnId,
        createdAt: now(),
        disagreements: result.disagreements,
        checkerModelId: selection.modelId,
        checkerFamily,
        workingFamily,
        differentFamily: isDifferentFamily(workingFamily, checkerFamily),
        passRate: passRate(stats),
        rated: stats.useful + stats.falseAlarms,
        demoted: isDemoted(stats),
        ...(result.usage ? { usage: result.usage } : {}),
      });
    }
    if (had || !result.agrees) fire();
  }

  async function review(event: OrvletTaskIndexTerminalEvent): Promise<void> {
    const target = event.target;
    const key = projectKey(target);
    await load();
    if ((!enabled.has(key) && !opinionEnabled.has(key)) || isRemote(target)) return;
    if (event.kind !== "turn.completed" || event.phase !== "completedSuccess") return;
    const snapshot = await options.agent.readSession({ ...target, runtimePolicy: "existing-only" });
    if (CHILD_KINDS.has(snapshot.session.sessionKind)) return;
    const messages = snapshot.messages;
    let last = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.info.role === "user") {
        last = index;
        break;
      }
    }
    if (last < 0) return;
    const userMessage = messages[last]!;
    const turnId = String((userMessage.info as { messageId?: unknown }).messageId ?? last);
    const turn = deriveSecondLookTurn({
      workspaceKey: key,
      taskId: target.sessionId,
      turnId,
      userRequest: userText(userMessage),
      parts: messages.slice(last + 1).flatMap((message) => message.parts) as never,
    });
    const projectTarget: ProjectTarget = {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    };
    const controller = controllerFor(projectTarget);
    if (opinionEnabled.has(key)) {
      const assistant = messages.slice(last + 1).find((message) => message.info.role === "assistant");
      const workingModel = (assistant?.info as { model?: { modelId?: string } } | undefined)?.model?.modelId ?? null;
      await secondOpinion(projectTarget, turn, workingModel);
    }
    if (!enabled.has(key)) return;
    const outcome = await controller.turnFinished(turn);
    if (!outcome) return;
    if (outcome.refusedToolCall) options.logger?.warn("Second look refused a reply that asked for a tool", { taskId: target.sessionId });
    // A new turn replaces the task's note; no note means the turn looked fine.
    const had = notes.delete(target.sessionId);
    if (outcome.note) {
      notes.set(target.sessionId, {
        ...outcome.note,
        taskId: target.sessionId,
        workspaceKey: key,
        turnId,
        createdAt: now(),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
      });
    }
    if (had || outcome.note) fire();
  }

  const subscription = options.terminalEvents((event) => {
    const run = review(event).catch((error: unknown) =>
      options.logger?.warn("Second look review failed", { error: error instanceof Error ? error.message : String(error) }),
    );
    pending.add(run);
    void run.finally(() => pending.delete(run));
  });

  return {
    async getSetting(params) {
      await load();
      return { enabled: enabled.has(projectKey(params)) };
    },
    async setSetting(params) {
      await load();
      const key = projectKey(params);
      if (params.enabled) enabled.add(key);
      else {
        enabled.delete(key);
        controllers.get(key)?.stopWorkspace(key);
        let changed = false;
        for (const [taskId, note] of notes) if (note.workspaceKey === key) changed = notes.delete(taskId) || changed;
        if (changed) fire();
      }
      await save();
      return { enabled: enabled.has(key) };
    },
    async getOpinionSetting(params) {
      await load();
      const key = projectKey(params);
      return { enabled: opinionEnabled.has(key), ...(checkerModels[key] ? { checkerModel: checkerModels[key] } : {}) };
    },
    async setOpinionSetting(params) {
      await load();
      const key = projectKey(params);
      if (params.enabled) opinionEnabled.add(key);
      else {
        opinionEnabled.delete(key);
        let changed = false;
        for (const [taskId, opinion] of opinions) if (opinion.workspaceKey === key) changed = opinions.delete(taskId) || changed;
        if (changed) fire();
      }
      if (params.checkerModel !== undefined) {
        if (params.checkerModel) checkerModels[key] = params.checkerModel;
        else delete checkerModels[key];
        opinionCompletions.delete(key);
      }
      await save();
      return { enabled: opinionEnabled.has(key), ...(checkerModels[key] ? { checkerModel: checkerModels[key] } : {}) };
    },
    async rateOpinion(params) {
      await load();
      for (const opinion of opinions.values()) {
        if (opinion.id !== params.opinionId || opinion.rating) continue;
        const stats = checkerStats[opinion.workspaceKey] ?? { useful: 0, falseAlarms: 0 };
        if (params.rating === "useful") stats.useful += 1;
        else stats.falseAlarms += 1;
        checkerStats[opinion.workspaceKey] = stats;
        opinion.rating = params.rating;
        opinion.passRate = passRate(stats);
        opinion.rated = stats.useful + stats.falseAlarms;
        opinion.demoted = isDemoted(stats);
        await save();
        fire();
        return;
      }
    },
    async getState() {
      return state();
    },
    async dismissNote(params) {
      for (const controller of controllers.values()) controller.dismiss(params.noteId);
      for (const [taskId, note] of notes) {
        if (note.id === params.noteId) {
          notes.delete(taskId);
          fire();
        }
      }
    },
    onDidChangeState: emitter.event,
    async whenIdle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    disposeAll() {
      subscription.dispose();
      emitter.dispose();
    },
  };
}
