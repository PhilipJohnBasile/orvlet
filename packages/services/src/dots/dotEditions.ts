// Bot research editions and follow-ups on the Local Host (specs/dots.md, "Daily editions" and
// "Follow-ups in a research chat"). Editions are read from the research runs' own tasks; a follow-up
// is a one-shot dot-research automation bound to a research run's task, created only here.
import {
  buildDotFollowUpPrompt,
  DOT_EDITIONS_SHOWN,
  DOT_FOLLOW_UP_RESULT_MAX,
  DOT_RESEARCH_AGENT_PROFILE_ID,
  dotFollowUpAutomationTitle,
  dotFollowUpRequestSchema,
  dotTurnReports,
  parseDotEditionCards,
  type DotActivityEntry,
  type DotEdition,
  type DotFollowUp,
  type DotFollowUpRequest,
  type DotSettings,
  type DotTaskTurn,
  type OrvletAutomation,
  type OrvletAutomationRun,
  type OrvletMessageWithParts,
} from "@orvlet/shared";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { OrvletAgentInternalPort } from "#src/orvlet-agent/orvletAgentInternalPorts.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("dots");

export type DotEditionAutomationPort = Pick<
  IOrvletAgentService,
  "listAutomations" | "listAutomationRuns" | "setAutomationEnabled"
> &
  Pick<OrvletAgentInternalPort, "createProfiledAutomation">;

/** Reads a task's turns (user prompt and the last assistant text that answered it). */
export type DotTaskTurnsReader = (taskId: string) => Promise<DotTaskTurn[]>;

/** A follow-up: a dot-research automation bound to an existing task (never the research schedule). */
export function isDotFollowUpAutomation(automation: OrvletAutomation): boolean {
  return automation.agentProfile === DOT_RESEARCH_AGENT_PROFILE_ID && Boolean(automation.targetTaskId);
}

const visibleText = (message: OrvletMessageWithParts) =>
  message.parts
    .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
    .join("\n")
    .trim();

/** Splits a task's messages into turns: each user prompt and the last assistant text after it. */
export function dotTaskTurns(messages: readonly OrvletMessageWithParts[]): DotTaskTurn[] {
  const turns: DotTaskTurn[] = [];
  for (const message of messages) {
    const text = visibleText(message);
    if (message.info.role === "user") {
      if (text) turns.push({ prompt: text, report: "" });
    } else if (text && turns.length > 0) {
      turns.at(-1)!.report = text;
    }
  }
  return turns;
}

/**
 * Reads a research task's turns. After a relaunch the task is not loaded in the research
 * workspace's agent ("Session is not active"); it is then resumed, as Activity Open does (no turn
 * starts and the task keeps its stored read-only snapshot), and read again.
 */
export async function readResearchTaskTurns(
  taskId: string,
  ports: {
    readMessages: (taskId: string) => Promise<readonly OrvletMessageWithParts[]>;
    resumeTask: (taskId: string) => Promise<unknown>;
  },
): Promise<DotTaskTurn[]> {
  try {
    return dotTaskTurns(await ports.readMessages(taskId));
  } catch (error) {
    if (!/not active/iu.test(error instanceof Error ? error.message : String(error))) throw error;
    await ports.resumeTask(taskId);
    return dotTaskTurns(await ports.readMessages(taskId));
  }
}

/** The newest succeeded research runs as editions of at most five cards. */
export async function listDotEditions(runs: readonly DotActivityEntry[], readTurns: DotTaskTurnsReader): Promise<DotEdition[]> {
  const finished = runs.filter((run) => run.outcome === "succeeded" && run.taskId).slice(0, DOT_EDITIONS_SHOWN);
  const editions: DotEdition[] = [];
  for (const run of finished) {
    try {
      const cards = parseDotEditionCards(dotTurnReports(await readTurns(run.taskId!)).edition);
      if (cards.length > 0) editions.push({ runId: run.runId, taskId: run.taskId!, createdAt: run.createdAt, cards });
    } catch (error) {
      // An unreadable task leaves out its edition; the rest still load.
      logger.warn("bot edition read failed", { runId: run.runId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return editions;
}

function followUpStatus(automation: OrvletAutomation, run: OrvletAutomationRun | undefined): DotFollowUp["status"] {
  if (!run) return automation.enabled ? "scheduled" : "cancelled";
  if (run.outcome === "succeeded") return "done";
  if (run.outcome === "failed" || run.outcome === "stopped" || run.dispatchStatus === "failed_to_dispatch") return "failed";
  return "running";
}

export interface DotFollowUpContext {
  automations: DotEditionAutomationPort;
  readTurns: DotTaskTurnsReader;
  workspacePath: string;
}

/** Every follow-up of the research workspace, newest first, with its own answer once it ran. */
export async function listDotFollowUps(context: DotFollowUpContext, options: { results?: boolean } = {}): Promise<DotFollowUp[]> {
  const automations = (await context.automations.listAutomations({ workspacePath: context.workspacePath })).filter(
    isDotFollowUpAutomation,
  );
  const rows: (DotFollowUp & { runCreatedAt?: number })[] = [];
  for (const automation of automations) {
    const runs = await context.automations.listAutomationRuns({ workspacePath: context.workspacePath, automationId: automation.automationId });
    const run = [...runs].sort((a, b) => b.createdAt - a.createdAt)[0];
    const runAt = run?.createdAt ?? automation.nextRunAt;
    rows.push({
      automationId: automation.automationId,
      taskId: automation.targetTaskId!,
      status: followUpStatus(automation, run),
      createdAt: automation.createdAt,
      ...(runAt !== undefined ? { runAt } : {}),
      ...(run?.error ? { error: run.error } : {}),
      ...(run ? { runCreatedAt: run.createdAt } : {}),
    });
  }
  // The n-th follow-up that ran in a task answered that task's n-th follow-up turn.
  const byTask = new Map<string, typeof rows>();
  for (const row of rows) if (row.runCreatedAt !== undefined) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row]);
  if (options.results === false) byTask.clear();
  for (const [taskId, ran] of byTask) {
    try {
      const reports = dotTurnReports(await context.readTurns(taskId)).followUps;
      ran.sort((a, b) => a.runCreatedAt! - b.runCreatedAt!).forEach((row, index) => {
        const text = reports[index]?.trim();
        if (text && row.status === "done") row.result = text.length > DOT_FOLLOW_UP_RESULT_MAX ? `${text.slice(0, DOT_FOLLOW_UP_RESULT_MAX - 1)}…` : text;
      });
    } catch (error) {
      logger.warn("bot follow-up result read failed", { taskId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return rows
    .map(({ runCreatedAt: _ran, ...row }) => row)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Schedules one read-only follow-up in a research run's own task. The user asked for it in
 * Activity; the task must be one of the research runs, and only one follow-up per task waits.
 */
export async function scheduleDotFollowUp(
  context: DotFollowUpContext & { settings: DotSettings; researchRuns: readonly DotActivityEntry[] },
  request: DotFollowUpRequest,
): Promise<DotFollowUp> {
  const parsed = dotFollowUpRequestSchema.parse(request);
  if (!context.researchRuns.some((run) => run.taskId === parsed.taskId)) {
    throw new Error("This task is not one of your bot's research runs.");
  }
  const waiting = (await listDotFollowUps(context, { results: false })).find((row) => row.taskId === parsed.taskId && row.status === "scheduled");
  if (waiting) throw new Error("A follow-up is already scheduled in this research chat. Cancel it first.");
  const created = await context.automations.createProfiledAutomation({
    workspacePath: context.workspacePath,
    title: dotFollowUpAutomationTitle(context.settings.name),
    // Replaced by the one-shot schedule relativeDelayMinutes builds.
    cronExpr: "* * * * *",
    relativeDelayMinutes: parsed.delayMinutes,
    recurring: false,
    prompt: buildDotFollowUpPrompt(context.settings.name, parsed.note),
    mode: "build",
    catchUpPolicy: "run-once",
    agentProfile: DOT_RESEARCH_AGENT_PROFILE_ID,
    targetTaskId: parsed.taskId,
  });
  return {
    automationId: created.automationId,
    taskId: parsed.taskId,
    status: "scheduled",
    createdAt: created.createdAt,
    ...(created.nextRunAt !== undefined ? { runAt: created.nextRunAt } : {}),
  };
}

/** Cancels a follow-up that has not run: its automation is turned off and stays listed. */
export async function cancelDotFollowUp(context: DotFollowUpContext, automationId: string): Promise<void> {
  const row = (await listDotFollowUps(context, { results: false })).find((entry) => entry.automationId === automationId);
  if (!row) throw new Error("This follow-up no longer exists.");
  if (row.status !== "scheduled") throw new Error("Only a follow-up that has not run yet can be cancelled.");
  await context.automations.setAutomationEnabled({ workspacePath: context.workspacePath, automationId, enabled: false });
}
