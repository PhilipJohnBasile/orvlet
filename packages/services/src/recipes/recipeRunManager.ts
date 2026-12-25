// The recipe run and success-check loop (specs/recipes.md, "Success check"). One owner: this
// manager holds every run's state; the UI only projects its snapshots.
import { randomUUID } from "node:crypto";
import { Emitter, type Event, type IDisposable } from "@orvlet/rpc";
import {
  buildSuccessCheckFollowUp,
  RECIPE_DEFAULT_CHECK_TIMEOUT_SECONDS,
  RECIPE_MAX_RETRIES,
  RECIPE_RUN_ACTIVE_STATUSES,
  recipeExtensionToMcpServer,
  type ModelSelection,
  type RecipeDefinition,
  type RecipeRunSnapshot,
  type TraceId,
} from "@orvlet/shared";
import type { IOrvletTaskService, OrvletTaskTerminalOutcome } from "#src/session/orvletTaskService.js";
import type { CheckSandboxResolution, SuccessCheckRunner } from "./successCheckRunner.js";

const MAX_FINISHED_RUNS = 50;

export type RecipeTaskPort = Pick<
  IOrvletTaskService,
  "createTask" | "sendPrompt" | "onDynamicTaskTerminalOutcome" | "onDynamicTaskEvent" | "deleteTask"
>;

export interface RecipeRunProject {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  root: string;
}

export interface StartRecipeRunInput {
  project: RecipeRunProject;
  recipeId: string;
  recipe: RecipeDefinition;
  prompt: string;
  modelSelection?: ModelSelection;
  /** Set for a run started as another run's sub-recipe. */
  parentRunId?: string;
  /**
   * Starts one sub-recipe of this run (specs/recipes.md, "Sub-recipes"): the service re-reads and
   * re-checks the file. Absent when the recipe has no sub-recipes.
   */
  startSubRecipe?: (entry: NonNullable<RecipeDefinition["subRecipes"]>["recipes"][number], parentRunId: string) => Promise<RecipeRunSnapshot>;
}

/** Sub-recipe outcomes that let a sequential chain continue. */
const SUB_RECIPE_SUCCESS: readonly RecipeRunSnapshot["status"][] = ["passed", "completed"];

interface RunRecord {
  snapshot: RecipeRunSnapshot;
  recipe: RecipeDefinition;
  startSubRecipe?: StartRecipeRunInput["startSubRecipe"];
  project: RecipeRunProject;
  currentInputId: string;
  /** Input id of the task's most recently started turn, from its turn-start events. */
  lastStartedInputId?: string;
  subscription: IDisposable | null;
  turnStartSubscription: IDisposable | null;
  checkAbort: AbortController | null;
}

export interface RecipeRunManagerOptions {
  tasks: RecipeTaskPort;
  runCheck: SuccessCheckRunner;
  resolveSandbox: (project: RecipeRunProject) => Promise<CheckSandboxResolution>;
  logger?: { warn(message: string, details?: Record<string, unknown>): void };
  now?: () => number;
}

export class RecipeRunManager {
  private readonly runs = new Map<string, RunRecord>();
  private readonly changeEmitter = new Emitter<RecipeRunSnapshot>();
  readonly onDidChangeRun: Event<RecipeRunSnapshot> = this.changeEmitter.event;
  private readonly now: () => number;

  constructor(private readonly options: RecipeRunManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  list(workspaceKey?: string): RecipeRunSnapshot[] {
    return [...this.runs.values()]
      .map((record) => record.snapshot)
      .filter((snapshot) => !workspaceKey || snapshot.workspaceKey === workspaceKey)
      .map((snapshot) => structuredClone(snapshot));
  }

  get(runId: string): RecipeRunSnapshot | null {
    const record = this.runs.get(runId);
    return record ? structuredClone(record.snapshot) : null;
  }

  async start(input: StartRecipeRunInput): Promise<RecipeRunSnapshot> {
    const runId = randomUUID();
    const check = input.recipe.successCheck;
    const extensions = input.recipe.extensions ?? [];
    const task = await this.options.tasks.createTask({
      workspacePath: input.project.workspacePath,
      ...(input.project.workspaceIdentity ? { workspaceIdentity: input.project.workspaceIdentity } : {}),
      ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      ...(input.recipe.settings?.mode ? { mode: input.recipe.settings.mode } : {}),
      // Extensions and tools (specs/recipes.md): added servers and a narrowing tool list.
      ...(extensions.length > 0 ? { extraMcpServers: extensions.map(recipeExtensionToMcpServer) } : {}),
      ...(input.recipe.tools?.length ? { toolAllowlist: [...input.recipe.tools] } : {}),
      // The first message is sent right away: the session row must be persisted by that input's
      // admission, as for automations (otherwise the first send fails its foreign key).
      deferPersistenceUntilFirstPrompt: true,
    });
    const startedAt = this.now();
    const record: RunRecord = {
      snapshot: {
        runId,
        recipeId: input.recipeId,
        recipeTitle: input.recipe.title,
        taskId: task.taskId,
        workspaceKey: input.project.workspaceKey,
        workspacePath: input.project.workspacePath,
        ...(input.project.workspaceIdentity ? { workspaceIdentity: input.project.workspaceIdentity } : {}),
        status: "running",
        retriesUsed: 0,
        maxRetries: Math.min(check?.maxRetries ?? 0, RECIPE_MAX_RETRIES),
        ...(check ? { check: { command: check.command } } : {}),
        ...(extensions.length > 0 ? { extensions: extensions.map((extension) => extension.name) } : {}),
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        ...(input.recipe.subRecipes
          ? { subRuns: input.recipe.subRecipes.recipes.map((entry) => ({ recipeId: entry.recipe, status: "pending" as const })) }
          : {}),
        startedAt,
        updatedAt: startedAt,
      },
      recipe: input.recipe,
      ...(input.startSubRecipe ? { startSubRecipe: input.startSubRecipe } : {}),
      project: input.project,
      currentInputId: `recipe:${runId}:0`,
      subscription: null,
      turnStartSubscription: null,
      checkAbort: null,
    };
    this.runs.set(runId, record);
    this.prune();
    // Subscribe before sending so a fast turn cannot finish unobserved. Turn starts tell which input
    // the running turn belongs to: a terminal outcome is attributed to the most recently started
    // turn, never to the last message this run sent (a user's turn may still be running then).
    record.turnStartSubscription = this.options.tasks.onDynamicTaskEvent({
      taskId: task.taskId,
      workspacePath: input.project.workspacePath,
      ...(input.project.workspaceIdentity ? { workspaceIdentity: input.project.workspaceIdentity } : {}),
      deliveryKind: "continuous",
    })((event) => {
      if (event.type === "task_run_started" && event.inputId) record.lastStartedInputId = event.inputId;
    });
    record.subscription = this.options.tasks.onDynamicTaskTerminalOutcome(task.taskId)((outcome) => {
      void this.handleOutcome(record, outcome);
    });
    this.fire(record);
    try {
      await this.send(record, input.prompt);
    } catch {
      // The first message never reached the task: remove the empty task from the task list
      // (specs/recipes.md, "Failure semantics"). The dialog keeps the values, so Start retries.
      await this.discardUnsentTask(record);
      throw new Error(record.snapshot.error ?? "The message could not be sent.");
    }
    return structuredClone(record.snapshot);
  }

  stop(runId: string): RecipeRunSnapshot | null {
    const record = this.runs.get(runId);
    if (!record) return null;
    if (this.isActive(record)) this.finish(record, "stopped");
    return structuredClone(record.snapshot);
  }

  disposeAll(): void {
    for (const record of this.runs.values()) {
      if (this.isActive(record)) this.finish(record, "stopped", "Orvlet closed before the run finished.");
    }
  }

  private isActive(record: RunRecord): boolean {
    return RECIPE_RUN_ACTIVE_STATUSES.includes(record.snapshot.status);
  }

  private async send(record: RunRecord, content: string): Promise<void> {
    try {
      await this.options.tasks.sendPrompt({
        taskId: record.snapshot.taskId,
        traceId: record.currentInputId as TraceId,
        content,
        clientMode: "desktop-continuous",
      });
    } catch (error) {
      this.finish(record, "agent-failed", `The message could not be sent: ${errorMessage(error)}`);
      throw error;
    }
  }

  /**
   * Removes the task whose first message could not be sent from the task list. `deleteTask` only
   * hides the task; the agent's session is kept, so no user data is deleted. A task that already
   * holds a sent message is never touched here (only the first send calls this).
   */
  private async discardUnsentTask(record: RunRecord): Promise<void> {
    const { taskId, workspacePath, workspaceIdentity } = record.snapshot;
    try {
      await this.options.tasks.deleteTask({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      this.update(record, {
        error: `${(record.snapshot.error ?? "The message could not be sent").replace(/\.?$/u, ".")} The empty task was removed; press Start to try again.`,
      });
    } catch (error) {
      this.options.logger?.warn("Recipe run could not remove the empty task", {
        runId: record.snapshot.runId,
        error: errorMessage(error),
      });
    }
  }

  private async handleOutcome(record: RunRecord, outcome: OrvletTaskTerminalOutcome): Promise<void> {
    // Only the turn this run started counts; a user's own message in the task is not followed.
    if (record.snapshot.status !== "running" && record.snapshot.status !== "retrying") return;
    if (!this.isOwnTurnOutcome(record, outcome)) return;
    if (outcome.outcome === "failed") {
      this.finish(record, "agent-failed", outcome.error ?? "The agent's turn failed.");
      return;
    }
    if (outcome.outcome === "stopped" || outcome.interrupted) {
      this.finish(record, "stopped", "The turn was stopped.");
      return;
    }
    const check = record.recipe.successCheck;
    if (!check) {
      this.finish(record, "completed");
      return;
    }
    await this.runCheck(record, check);
  }

  /**
   * Whether a terminal outcome ends the turn this run started (specs/recipes.md "Success check"):
   * correlated by the input id of the most recently started turn when turn starts are observed,
   * otherwise by the outcome's own input id, which must then match exactly.
   */
  private isOwnTurnOutcome(record: RunRecord, outcome: OrvletTaskTerminalOutcome): boolean {
    if (record.lastStartedInputId !== undefined) {
      if (record.lastStartedInputId !== record.currentInputId) return false;
      return outcome.inputId === undefined || outcome.inputId === record.currentInputId;
    }
    return outcome.inputId === record.currentInputId;
  }

  private async runCheck(record: RunRecord, check: NonNullable<RecipeDefinition["successCheck"]>): Promise<void> {
    this.update(record, { status: "checking" });
    const sandbox = await this.options.resolveSandbox(record.project).catch(
      (error: unknown): CheckSandboxResolution => ({ ok: false, reason: errorMessage(error) }),
    );
    if (!this.isActive(record)) return;
    if (!sandbox.ok) {
      this.finish(record, "check-unavailable", sandbox.reason);
      return;
    }
    record.snapshot.check = { ...record.snapshot.check!, sandbox: sandbox.sandbox.label };
    const abort = new AbortController();
    record.checkAbort = abort;
    let result;
    try {
      result = await this.options.runCheck({
        command: check.command,
        cwd: record.project.root,
        timeoutMs: (check.timeoutSeconds ?? RECIPE_DEFAULT_CHECK_TIMEOUT_SECONDS) * 1000,
        sandbox: sandbox.sandbox,
        signal: abort.signal,
      });
    } catch (error) {
      if (this.isActive(record)) this.finish(record, "check-unavailable", errorMessage(error));
      return;
    } finally {
      record.checkAbort = null;
    }
    if (!this.isActive(record)) return;
    record.snapshot.check = {
      ...record.snapshot.check!,
      lastExitCode: result.exitCode,
      lastOutputTail: result.output.slice(-4_000),
      timedOut: result.timedOut,
    };
    if (result.exitCode === 0 && !result.timedOut) {
      this.finish(record, "passed");
      return;
    }
    if (record.snapshot.retriesUsed >= record.snapshot.maxRetries) {
      this.finish(record, "check-failed");
      return;
    }
    const retry = record.snapshot.retriesUsed + 1;
    record.currentInputId = `recipe:${record.snapshot.runId}:${retry}`;
    this.update(record, { status: "retrying", retriesUsed: retry });
    await this.send(
      record,
      buildSuccessCheckFollowUp({
        command: check.command,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        output: result.output,
        retry,
        maxRetries: record.snapshot.maxRetries,
      }),
    ).catch((error: unknown) => {
      this.options.logger?.warn("Recipe follow-up could not be sent", {
        runId: record.snapshot.runId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
  }

  private update(record: RunRecord, patch: Partial<RecipeRunSnapshot>): void {
    Object.assign(record.snapshot, patch, { updatedAt: this.now() });
    this.fire(record);
  }

  private finish(record: RunRecord, status: RecipeRunSnapshot["status"], error?: string): void {
    record.subscription?.dispose();
    record.subscription = null;
    record.turnStartSubscription?.dispose();
    record.turnStartSubscription = null;
    record.checkAbort?.abort();
    record.checkAbort = null;
    const patch: Partial<RecipeRunSnapshot> = { status };
    if (error) patch.error = error;
    this.update(record, patch);
    this.afterFinish(record);
  }

  /**
   * Sub-recipes (specs/recipes.md): after a run ends with passed or completed, its sub-recipes
   * start, one after another (each after the previous passed or completed) or all at once.
   * Otherwise they are skipped. A parent run follows its children's outcomes in `subRuns`.
   */
  private afterFinish(record: RunRecord): void {
    const parentRunId = record.snapshot.parentRunId;
    if (parentRunId) this.childFinished(parentRunId, record.snapshot);
    const plan = record.recipe.subRecipes;
    if (!plan || !record.snapshot.subRuns) return;
    if (!SUB_RECIPE_SUCCESS.includes(record.snapshot.status) || !record.startSubRecipe) {
      this.update(record, {
        subRuns: record.snapshot.subRuns.map((entry) => ({ ...entry, status: "skipped" as const })),
      });
      return;
    }
    if (plan.mode === "parallel") {
      plan.recipes.forEach((_, index) => void this.startChild(record, index));
    } else {
      void this.startChild(record, 0);
    }
  }

  private async startChild(parent: RunRecord, index: number): Promise<void> {
    const entry = parent.recipe.subRecipes?.recipes[index];
    const subRuns = parent.snapshot.subRuns;
    if (!entry || !subRuns || !parent.startSubRecipe) return;
    try {
      const child = await parent.startSubRecipe(entry, parent.snapshot.runId);
      const current = parent.snapshot.subRuns ?? subRuns;
      this.update(parent, {
        subRuns: current.map((run, position) =>
          position === index ? { recipeId: run.recipeId, runId: child.runId, status: child.status } : run,
        ),
      });
      // A child that already ended (it failed to send) is reported like any other end.
      if (!RECIPE_RUN_ACTIVE_STATUSES.includes(child.status)) this.childFinished(parent.snapshot.runId, child);
    } catch (error) {
      const current = parent.snapshot.subRuns ?? subRuns;
      this.update(parent, {
        subRuns: current.map((run, position) =>
          position === index
            ? { recipeId: run.recipeId, status: "agent-failed" as const, error: errorMessage(error) }
            : parent.recipe.subRecipes?.mode !== "parallel" && position > index
              ? { ...run, status: "skipped" as const }
              : run,
        ),
      });
    }
  }

  private childFinished(parentRunId: string, child: RecipeRunSnapshot): void {
    const parent = this.runs.get(parentRunId);
    const subRuns = parent?.snapshot.subRuns;
    if (!parent || !subRuns) return;
    const index = subRuns.findIndex((run) => run.runId === child.runId);
    if (index < 0 || subRuns[index]!.status === child.status) return;
    const succeeded = SUB_RECIPE_SUCCESS.includes(child.status);
    const sequential = parent.recipe.subRecipes?.mode !== "parallel";
    this.update(parent, {
      subRuns: subRuns.map((run, position) =>
        position === index
          ? { ...run, status: child.status, ...(child.error ? { error: child.error } : {}) }
          : sequential && !succeeded && position > index && run.status === "pending"
            ? { ...run, status: "skipped" as const }
            : run,
      ),
    });
    if (sequential && succeeded && index + 1 < subRuns.length && subRuns[index + 1]!.status === "pending") {
      void this.startChild(parent, index + 1);
    }
  }

  private fire(record: RunRecord): void {
    this.changeEmitter.fire(structuredClone(record.snapshot));
  }

  private prune(): void {
    const finished = [...this.runs.values()].filter((record) => !this.isActive(record));
    for (const record of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_RUNS))) {
      this.runs.delete(record.snapshot.runId);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
