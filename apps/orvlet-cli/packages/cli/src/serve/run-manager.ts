// The run table of `orvlet serve` (specs/headless-server.md): admission (live-run limit, allowed
// workspaces, environment profiles) and lookup. Each run owns its own state (serve-run.ts).
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { localAcpCommand, runSetupScript } from "./acp-launch.js";
import { agentProfileId, requireEnvironment, type EnvironmentProfile } from "./config-files.js";
import { ServeApiError } from "./errors.js";
import type { RunSummary, StartRunInput } from "./run-types.js";
import { ServeRun } from "./serve-run.js";

const MAX_RETAINED_RUNS = 200;

/** Options only server-internal callers pass; the API never sets them. */
export interface StartRunOptions {
  /**
   * One folder outside `--workspace` this start may use: the dot's research workspace for the
   * dot's own schedule (specs/headless-server.md, "The dot on an always-on host").
   */
  internalWorkspace?: string;
}

export interface RunManagerOptions {
  env: NodeJS.ProcessEnv;
  workspaces: string[];
  maxRuns: number;
  version: string;
}

export class ServeRunManager {
  private readonly runs = new Map<string, ServeRun>();
  /** Starts admitted but not yet in the table; counted so parallel starts cannot pass the limit. */
  private reserved = 0;
  private shuttingDown = false;

  constructor(private readonly options: RunManagerOptions) {}

  /**
   * The server is stopping: new runs and new messages are refused with the distinguishable
   * `shutting_down` error while the live runs end (specs/sdk-host-control.md, row 1785).
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    for (const run of this.runs.values()) run.beginShutdown();
  }

  list(): RunSummary[] {
    return [...this.runs.values()].map((run) => run.summary()).reverse();
  }

  get(runId: string): ServeRun {
    const run = this.runs.get(runId);
    if (!run) throw new ServeApiError("not_found", `No run ${runId}.`);
    return run;
  }

  liveCount(): number {
    return [...this.runs.values()].filter((run) => run.live).length;
  }

  /** Whether a run of this owner (a routine) is still busy. */
  ownerBusy(deviceId: string): boolean {
    return [...this.runs.values()].some((run) => run.init.owner.deviceId === deviceId && (run.status === "running" || run.status === "starting"));
  }

  async start(
    input: StartRunInput,
    owner: { deviceId: string; name: string },
    authorize?: (admitted: { cwd: string; agentId: string; mode: string }) => void,
    options: StartRunOptions = {},
  ): Promise<ServeRun> {
    if (this.shuttingDown) throw new ServeApiError("shutting_down", "The server is stopping and accepts no new runs.");
    if (!agentProfileId.safeParse(input.agentId).success)
      throw new ServeApiError("invalid_params", `Unknown agent ${input.agentId}.`);
    if (!input.prompt.trim()) throw new ServeApiError("invalid_params", "The prompt is empty.");
    // The slot is reserved before the first await, so parallel starts are admitted one by one.
    if (this.liveCount() + this.reserved >= this.options.maxRuns)
      throw new ServeApiError("too_many_runs", `At most ${this.options.maxRuns} runs can be open at once.`);
    this.reserved += 1;
    try {
      return await this.admit(input, owner, authorize, options);
    } finally {
      this.reserved -= 1;
    }
  }

  private async admit(
    input: StartRunInput,
    owner: { deviceId: string; name: string },
    authorize: ((admitted: { cwd: string; agentId: string; mode: string }) => void) | undefined,
    options: StartRunOptions,
  ): Promise<ServeRun> {
    const cwd = await this.allowedCwd(input.cwd ?? this.options.workspaces[0]!, options.internalWorkspace);
    // The caller's own limits (a linked user's workspaces, agents and modes) on the resolved folder.
    authorize?.({ cwd, agentId: input.agentId, mode: input.mode ?? "build" });
    let profile: EnvironmentProfile | undefined;
    if (input.environment) {
      try {
        profile = await requireEnvironment(this.options.env, input.environment);
      } catch (error) {
        throw new ServeApiError("invalid_params", error instanceof Error ? error.message : String(error));
      }
      if (profile.runner)
        throw new ServeApiError("invalid_params", "Environments with a runner run through `orvlet agent run --runner` or a server started on that runner.");
    }
    const run = new ServeRun({
      id: randomBytes(9).toString("base64url"),
      agentId: input.agentId,
      cwd,
      mode: input.mode ?? "build",
      ...(input.environment ? { environment: input.environment } : {}),
      owner,
      version: this.options.version,
    });
    this.runs.set(run.id, run);
    this.prune();
    const setupScript = profile?.setup;
    void run.start(
      {
        command: localAcpCommand(this.options.env, profile, cwd, {
          // Scheduled runs (routines and the dot's research) never create or change schedules.
          disableAutomationTools: owner.name.startsWith("routine:") || owner.name.startsWith("dot:"),
          // A device's run sees the project's memory index but is offered no memory tools, so a
          // memory's full text is never recalled to another identity (specs/memory-review-corrections.md).
          disableMemoryTools: true,
        }),
        ...(input.agentId !== "default" ? { agentProfile: input.agentId } : {}),
        ...(profile?.permissionProfile ? { permissionProfile: profile.permissionProfile } : {}),
        ...(input.sessionId ? { resumeSessionId: input.sessionId } : {}),
        ...(setupScript && profile
          ? {
              setup: async () => {
                const result = await runSetupScript(setupScript, cwd, this.options.env, profile, undefined);
                return { code: result.code, output: `${result.stdout}${result.stderr}` };
              },
            }
          : {}),
      },
      input.prompt,
    );
    return run;
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.runs.values()].map((run) => run.close()));
  }

  private prune(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return;
    for (const [id, run] of this.runs) {
      if (this.runs.size <= MAX_RETAINED_RUNS) break;
      if (!run.live) this.runs.delete(id);
    }
  }

  private async allowedCwd(requested: string, internalWorkspace?: string): Promise<string> {
    if (!isAbsolute(requested)) throw new ServeApiError("invalid_params", "cwd must be an absolute path.");
    let real: string;
    try {
      real = await realpath(resolve(requested));
      if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
    } catch {
      throw new ServeApiError("invalid_params", `The folder does not exist: ${requested}`);
    }
    // The dot's research workspace, for the dot's own schedule only (never an API caller).
    if (internalWorkspace && real === (await realpath(internalWorkspace).catch(() => undefined))) return real;
    for (const workspace of this.options.workspaces) {
      const rel = relative(workspace, real);
      if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) return real;
    }
    throw new ServeApiError("forbidden", `Runs may start only in the server's workspaces (${this.options.workspaces.join(", ")}).`);
  }
}
