// Approval-gated Cron tools for a self-hosted ACP session (specs/runner-agent-owned-schedules-v153-row1368.md).
// The runner routine file remains the single source of truth; this is only its workspace-scoped tool adapter.

import type {
  AutomationCreateContext,
  AutomationPort,
  CronAutomation,
  CronCreateInput,
  CronDeleteInput,
  CronUpdateInput,
} from "@orvlet/contracts";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseModelPickerValue } from "@orvlet/shared/model-selection";
import { CronScheduleError, nextCronOccurrence, parseCronSchedule } from "@orvlet/shared/cron-schedule";
import {
  ROUTINE_ID_PATTERN,
  ROUTINE_MODES,
  newRoutineId,
  readRunRecords,
  readRoutines,
  routinePaths,
  withStateLock,
  writeRoutines,
  type Routine,
} from "./routines-store.js";

const UNSUPPORTED_SCHEDULE =
  "Runner-owned agent schedules currently support recurring five-field cron expressions only. Relative delays, finite run limits, and custom interval schedules are not available here.";

function assertCronSupported(input: {
  cron?: string;
  delayMinutes?: number | null;
  recurring?: boolean;
  maxRuns?: number | null;
  intervalUnit?: string;
  interval?: number;
}): asserts input is typeof input & { cron: string } {
  if (
    !input.cron ||
    (typeof input.delayMinutes === "number") ||
    input.recurring === false ||
    input.maxRuns !== undefined ||
    input.intervalUnit !== undefined ||
    input.interval !== undefined
  ) {
    throw new Error(UNSUPPORTED_SCHEDULE);
  }
  try {
    parseCronSchedule(input.cron);
  } catch (error) {
    if (error instanceof CronScheduleError) throw new Error(error.message, { cause: error });
    throw error;
  }
}

function scopeCwd(cwd: string): string {
  return resolve(cwd);
}

export function createRunnerRoutineAutomationPort(input: {
  cwd: string;
  env: NodeJS.ProcessEnv;
}): AutomationPort {
  const paths = routinePaths(input.env);
  const workspacePath = scopeCwd(input.cwd);

  const inWorkspace = (routines: readonly Routine[]): Routine[] =>
    routines.filter((routine) => scopeCwd(routine.cwd) === workspacePath);

  const toAutomation = async (routine: Routine): Promise<CronAutomation> => {
    const runs = await readRunRecords(paths, routine.id);
    const latest = runs[0];
    const next = routine.enabled
      ? nextCronOccurrence(parseCronSchedule(routine.cron), new Date())
      : undefined;
    const modelSelection = routine.selectedModel
      ? parseModelPickerValue(routine.selectedModel)
      : undefined;
    return {
      automationId: routine.id,
      title: routine.name,
      cronExpr: routine.cron,
      prompt: routine.prompt,
      enabled: routine.enabled,
      lifecycleStatus: routine.enabled ? "active" : "paused",
      ...(next ? { nextRunAt: next.getTime() } : {}),
      ...(latest ? { lastRunAt: Date.parse(latest.startedAt) } : {}),
      runCount: runs.length,
      recurring: true,
      ...(modelSelection ? { modelSelection } : {}),
      mode: routine.mode,
    };
  };

  return {
    async create(rawInput: CronCreateInput, rawContext?: AutomationCreateContext): Promise<CronAutomation> {
      const createContext = rawContext;
      assertCronSupported(rawInput);
      const title = rawInput.title.trim();
      const prompt = rawInput.prompt.trim();
      if (!title || title.length > 80) throw new Error("A runner routine title must contain 1 to 80 characters.");
      if (!prompt || prompt.length > 64 * 1024) throw new Error("A runner routine needs a prompt of at most 64 KiB.");

      const requestedMode = createContext?.mode ?? "build";
      const mode = requestedMode === "auto" ? "build" : requestedMode;
      if (mode === "yolo") {
        throw new Error("Full access is not available for runner routines because nobody is present when they run.");
      }
      if (!(ROUTINE_MODES as readonly string[]).includes(mode)) {
        throw new Error("A runner routine needs plan, build or edit mode.");
      }
      const selectedModel = createContext?.model?.trim();
      if (selectedModel) parseModelPickerValue(selectedModel);
      const createRequestKey = createContext?.sessionId && createContext.turnId && createContext.toolCallId
        ? createHash("sha256")
            .update(`${workspacePath}\0${createContext.sessionId}\0${createContext.turnId}\0${createContext.toolCallId}`)
            .digest("hex")
        : undefined;
      const routine: Routine = {
        id: newRoutineId(),
        name: title,
        cron: parseCronSchedule(rawInput.cron).expression,
        prompt,
        cwd: workspacePath,
        mode: mode as Routine["mode"],
        timeoutMinutes: 60,
        env: {},
        enabled: true,
        createdAt: new Date().toISOString(),
        ...(createRequestKey ? { createRequestKey } : {}),
        ...(selectedModel ? { selectedModel } : {}),
      };
      const admitted = await withStateLock(paths, async () => {
        const routines = await readRoutines(paths);
        if (createRequestKey) {
          const prior = routines.find(
            (existing) => existing.createRequestKey === createRequestKey && scopeCwd(existing.cwd) === workspacePath,
          );
          if (prior) return prior;
        }
        await writeRoutines(paths, [...routines, routine]);
        return routine;
      });
      return await toAutomation(admitted);
    },

    async update(update: CronUpdateInput): Promise<CronAutomation> {
      assertCronSupported({
        cron: update.cron ?? "* * * * *",
        recurring: update.recurring,
        maxRuns: update.maxRuns,
        intervalUnit: update.intervalUnit,
        interval: update.interval,
      });
      if (!ROUTINE_ID_PATTERN.test(update.id)) throw new Error(`No runner routine ${update.id} in this workspace.`);
      const title = update.title.trim();
      if (!title || title.length > 80) throw new Error("A runner routine title must contain 1 to 80 characters.");
      const updated = await withStateLock(paths, async () => {
        const routines = await readRoutines(paths);
        const scoped = inWorkspace(routines);
        const current = scoped.find((routine) => routine.id === update.id);
        if (!current) throw new Error(`No runner routine ${update.id} in this workspace.`);
        const cron = update.cron !== undefined ? parseCronSchedule(update.cron).expression : current.cron;
        const next: Routine = {
          ...current,
          name: title,
          cron,
          // A changed schedule starts from now: an occurrence of the new expression that is already
          // past is never run as a catch-up (specs/remote-scheduled-routines.md, "Pause and resume").
          ...(cron !== current.cron ? { lastScheduledFor: new Date().toISOString() } : {}),
          ...(update.prompt !== undefined ? { prompt: update.prompt.trim() } : {}),
        };
        const replacement = new Map([[next.id, next]]);
        await writeRoutines(paths, routines.map((routine) => replacement.get(routine.id) ?? routine));
        return next;
      });
      return await toAutomation(updated);
    },

    async list(): Promise<CronAutomation[]> {
      const routines = inWorkspace(await readRoutines(paths));
      return await Promise.all(routines.map(toAutomation));
    },

    async delete(input: CronDeleteInput): Promise<boolean> {
      if (!ROUTINE_ID_PATTERN.test(input.id)) return false;
      return await withStateLock(paths, async () => {
        const routines = await readRoutines(paths);
        const scoped = inWorkspace(routines);
        if (!scoped.some((routine) => routine.id === input.id)) return false;
        await writeRoutines(paths, routines.filter((routine) => routine.id !== input.id));
        return true;
      });
    },
  };
}
