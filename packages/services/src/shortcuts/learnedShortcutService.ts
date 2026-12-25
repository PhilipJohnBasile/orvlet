// Learned shortcut replay (specs/learned-shortcut-replay.md): record the resolved steps of a
// successful desktop or voice request, and replay them deterministically when the exact same
// request comes back — with no model in the path. The Host service holds no model port at all: a
// replay can only reach the approval surface and the step executor it is given, so a shortcut can
// never bypass permissions. Every step is approved again before it runs; a denial or a failure
// stops the replay at that step and later steps never run.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  matchLearnedShortcut,
  normalizeShortcutTrigger,
  validateLearnedShortcut,
  type LearnedShortcut,
  type LearnedShortcutStep,
} from "@orvlet/shared/learned-shortcuts";
import { writeFileGuarded } from "@orvlet/shared/command-sandbox-spawn";

/** Where a workspace's shortcuts live; one JSON file per workspace, reviewable like a routine. */
export function learnedShortcutPath(workspaceRoot: string): string {
  return join(workspaceRoot, ".orvlet", "learned-shortcuts.json");
}

export interface LearnedShortcutStorePort {
  load(workspaceKey: string): Promise<LearnedShortcut[]>;
  save(workspaceKey: string, shortcuts: LearnedShortcut[]): Promise<void>;
}

/**
 * The only way a replay reaches the outside world. The runtime wires this to the same approval
 * surface and the same executor RunRoutine uses; tests wire a scripted fake. There is deliberately
 * no model method here — replay never calls a model (row 1981).
 */
export interface LearnedShortcutReplayPort {
  /** Ask the approval surface about one step, offering the scope the user granted when it first ran. */
  requestStepApproval(
    step: LearnedShortcutStep,
    position: { number: number; total: number },
  ): Promise<"allow" | "deny">;
  /** Run one approved step. Called only after requestStepApproval returned "allow". */
  runStep(
    step: LearnedShortcutStep,
    position: { number: number; total: number },
  ): Promise<{ ok: boolean; text?: string }>;
}

export type LearnedShortcutStepStatus = "approved" | "denied" | "failed" | "done" | "skipped";

export interface LearnedShortcutStepResult {
  number: number;
  tool: string;
  status: LearnedShortcutStepStatus;
  /** Short output or the denial/failure reason; never a screenshot or a page dump. */
  text?: string;
}

export type LearnedShortcutReplayOutcome =
  | { matched: false }
  | {
      matched: true;
      shortcut: LearnedShortcut;
      /** What will run, before anything runs (the approval surface shows this). */
      plan: Array<{ number: number; tool: string; approvalScope: LearnedShortcutStep["approvalScope"] }>;
      completed: boolean;
      /** The 1-based step the replay stopped at, when it did not complete. */
      stoppedAt?: number;
      steps: LearnedShortcutStepResult[];
    };

export interface LearnedShortcutRecordInput {
  workspaceKey: string;
  request: string;
  source: "voice" | "desktop";
  steps: LearnedShortcutStep[];
  taskId?: string;
}

export type LearnedShortcutRecordResult =
  | { recorded: false; reason: string }
  | { recorded: true; shortcut: LearnedShortcut; replaced: boolean };

export interface ILearnedShortcutService {
  /** Record (or replace, on the exact same trigger) the resolved steps of a successful request. */
  record(input: LearnedShortcutRecordInput): Promise<LearnedShortcutRecordResult>;
  list(workspaceKey: string): Promise<LearnedShortcut[]>;
  /** Forget one shortcut; false when it is not there. */
  forget(workspaceKey: string, id: string): Promise<boolean>;
  /**
   * The exact re-trigger: an identical request replays its steps with no model, through the same
   * approval surface. A request with no exact match returns { matched: false } and the caller
   * proceeds to the model as before.
   */
  replayIfExact(request: string, workspaceKey: string, port: LearnedShortcutReplayPort): Promise<LearnedShortcutReplayOutcome>;
  /** The one shortcut whose trigger is exactly this request text, or null (the runtime admission check). */
  findExact(request: string, workspaceKey: string): Promise<LearnedShortcut | null>;
}

/** A JSON file per workspace under `.orvlet/`; written atomically, read defensively. */
export function createFileLearnedShortcutStore(workspaceRootFor: (workspaceKey: string) => string): LearnedShortcutStorePort {
  const cache = new Map<string, LearnedShortcut[]>();
  return {
    async load(workspaceKey) {
      const cached = cache.get(workspaceKey);
      if (cached) return cached.map((shortcut) => ({ ...shortcut }));
      try {
        const text = await readFile(learnedShortcutPath(workspaceRootFor(workspaceKey)), "utf8");
        const parsed: unknown = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed.filter(isStoredShortcut) : [];
        cache.set(workspaceKey, list);
        return list.map((shortcut) => ({ ...shortcut }));
      } catch {
        cache.set(workspaceKey, []);
        return [];
      }
    },
    async save(workspaceKey, shortcuts) {
      cache.set(workspaceKey, shortcuts.map((shortcut) => ({ ...shortcut })));
      // The guarded write path (specs/tool-approvals.md): atomic, parent-creating, symlink-refusing.
      await writeFileGuarded(learnedShortcutPath(workspaceRootFor(workspaceKey)), `${JSON.stringify(shortcuts, null, 2)}\n`, {
        createParents: true,
      });
    },
  };
}

function isStoredShortcut(value: unknown): value is LearnedShortcut {
  const record = (value ?? null) as Partial<LearnedShortcut> | null;
  return (
    !!record &&
    typeof record.id === "string" &&
    typeof record.trigger === "string" &&
    (record.source === "voice" || record.source === "desktop") &&
    Array.isArray(record.steps) &&
    record.steps.every(
      (step) => !!step && typeof step.tool === "string" && !!step.input && typeof step.input === "object",
    )
  );
}

/** In-memory store for tests and for hosts that keep shortcuts only for this session. */
export function createInMemoryLearnedShortcutStore(): LearnedShortcutStorePort {
  const data = new Map<string, LearnedShortcut[]>();
  return {
    async load(workspaceKey) {
      return (data.get(workspaceKey) ?? []).map((shortcut) => ({ ...shortcut }));
    },
    async save(workspaceKey, shortcuts) {
      data.set(workspaceKey, shortcuts.map((shortcut) => ({ ...shortcut })));
    },
  };
}

export function createLearnedShortcutService(options: {
  store: LearnedShortcutStorePort;
  now?: () => number;
}): ILearnedShortcutService {
  const now = options.now ?? Date.now;

  async function replace(workspaceKey: string, update: (list: LearnedShortcut[]) => LearnedShortcut[]): Promise<LearnedShortcut[]> {
    const list = await options.store.load(workspaceKey);
    // One shortcut per trigger; the list is bounded by the distinct triggers the user recorded.
    const next = update(list).slice(0, 500);
    await options.store.save(workspaceKey, next);
    return next;
  }

  return {
    async record(input) {
      const validated = validateLearnedShortcut({
        trigger: input.request,
        source: input.source,
        steps: input.steps,
        recordedAt: now(),
        ...(input.taskId ? { taskId: input.taskId } : {}),
      });
      if (typeof validated === "string") return { recorded: false, reason: validated };
      const list = await options.store.load(input.workspaceKey);
      const replaced = list.some((shortcut) => shortcut.trigger === validated.trigger);
      await replace(input.workspaceKey, (current) => [
        validated,
        ...current.filter((shortcut) => shortcut.trigger !== validated.trigger),
      ]);
      return { recorded: true, shortcut: validated, replaced };
    },

    async list(workspaceKey) {
      return options.store.load(workspaceKey);
    },

    async forget(workspaceKey, id) {
      const before = await options.store.load(workspaceKey);
      if (!before.some((shortcut) => shortcut.id === id)) return false;
      await replace(workspaceKey, (current) => current.filter((shortcut) => shortcut.id !== id));
      return true;
    },

    async findExact(request, workspaceKey) {
      const trigger = normalizeShortcutTrigger(request);
      if (!trigger) return null;
      return matchLearnedShortcut(trigger, await options.store.load(workspaceKey));
    },

    async replayIfExact(request, workspaceKey, port) {
      const trigger = normalizeShortcutTrigger(request);
      if (!trigger) return { matched: false };
      const shortcut = matchLearnedShortcut(trigger, await options.store.load(workspaceKey));
      if (!shortcut) return { matched: false };
      const total = shortcut.steps.length;
      const plan = shortcut.steps.map((step, index) => ({
        number: index + 1,
        tool: step.tool,
        approvalScope: step.approvalScope,
      }));
      const steps: LearnedShortcutStepResult[] = [];
      let completed = true;
      let stoppedAt: number | undefined;
      for (const [index, step] of shortcut.steps.entries()) {
        const position = { number: index + 1, total };
        // Every step asks again. A shortcut never carries an approval that skips the prompt; the
        // recorded scope is only the scope the surface offers (once, or this project).
        const approval = await port.requestStepApproval(step, position);
        if (approval !== "allow") {
          steps.push({ number: position.number, tool: step.tool, status: "denied", text: "The step was not approved." });
          completed = false;
          stoppedAt = position.number;
          break;
        }
        steps.push({ number: position.number, tool: step.tool, status: "approved" });
        const result = await port.runStep(step, position);
        if (!result.ok) {
          steps[steps.length - 1] = {
            number: position.number,
            tool: step.tool,
            status: "failed",
            ...(result.text ? { text: result.text } : {}),
          };
          completed = false;
          stoppedAt = position.number;
          break;
        }
        steps[steps.length - 1] = {
          number: position.number,
          tool: step.tool,
          status: "done",
          ...(result.text ? { text: result.text } : {}),
        };
      }
      return { matched: true, shortcut, plan, completed, ...(stoppedAt ? { stoppedAt } : {}), steps };
    },
  };
}
