// Ring groups (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring groups in
// Settings"): Main is the single owner of this Mac's ring rank processes. It keeps the chosen paths
// and rank in `mlx-ring.json`, validates the group file with the Engine's rules, checks the pairing
// secret file's ownership and mode without ever exposing its bytes, starts each local rank as
// `orvlet-engine mlx-ring-serve` in its own process group behind the parent-death watchdog, reads
// their status lines and stops them. The per-run API token stays in this object. Electron-free, so
// tests drive it with real child processes.
import { randomBytes } from "node:crypto";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { attachParentDeathWatchdog, withParentDeathWatchdogStdio, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import {
  MLX_RING_STOP_GRACE_MS,
  mlxRingCommandSchema,
  mlxRingGroupProblem,
  mlxRingSettingsSchema,
  mlxRingEventLineSchema,
  mlxRingFailureLineSchema,
  mlxRingStateSchema,
  parseMlxRingEndpointLines,
  type MlxRingCommandResult,
  type MlxRingGroupFile,
  type MlxRingRankStatus,
  type MlxRingSettings,
  type MlxRingState,
  type MlxRingTestResult,
} from "@orvlet/shared/orvlet-engine-mlx-ring";
import { boundedText as bounded, inspectMlxRingFiles, mlxRingErrorMessage as message, mlxRingTestResult, type MlxRingInspection } from "./mlxRingInspection.row1187.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const MAX_STATUS_LINE_CHARS = 8_192;
const TEST_REQUEST_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const JOIN_TIMEOUT_SECONDS = 60;

export interface MlxRingSupervisorDeps {
  /** The bundled `orvlet-engine`; null when this build has none. */
  executablePath: string | null;
  /** `{settings directory}/mlx-ring.json`. */
  settingsFilePath: string;
  /** Where "Create group file" writes `<groupID>.json`. */
  groupsDirectory: string;
  logger: Logger;
  onStateChanged?: (state: MlxRingState) => void;
  /** Work offline: only an all-loopback group may start. */
  isOffline?: () => boolean;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  fetch?: typeof fetch;
  now?: () => number;
  stopGraceMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface RankRuntime {
  status: MlxRingRankStatus;
  child?: ChildProcess;
  exited: Promise<void>;
}

interface Run {
  startedAt: number;
  localRanks: number[];
  ranks: Map<number, RankRuntime>;
  token: string;
  endpoint?: { baseUrl: string; model: string };
  stopRequested: boolean;
}

export class MlxRingSupervisor {
  private settings: MlxRingSettings = mlxRingSettingsSchema.parse({});
  private inspection: MlxRingInspection = {};
  private run: Run | undefined;
  private lastTest: MlxRingTestResult | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly deps: MlxRingSupervisorDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Reads the saved paths and inspects them. Never starts a rank. */
  async initialize(): Promise<void> {
    try {
      const raw = await readFile(this.deps.settingsFilePath, "utf8");
      const parsed = mlxRingSettingsSchema.safeParse(JSON.parse(raw));
      if (parsed.success) this.settings = parsed.data;
      else this.deps.logger.warn("[mlx-ring] the saved ring settings were not valid; starting empty");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.logger.warn("[mlx-ring] reading the ring settings failed", message(error));
    }
    await this.inspect();
    this.emit();
  }

  getState(): MlxRingState {
    const run = this.run;
    const { canStart, problem } = this.startCheck();
    return mlxRingStateSchema.parse({
      available: this.deps.executablePath !== null,
      settings: this.settings,
      ...this.inspection,
      ...(run
        ? {
            run: {
              startedAt: run.startedAt,
              localRanks: run.localRanks,
              ranks: [...run.ranks.values()].map((runtime) => runtime.status),
              ...(run.endpoint ? { endpoint: run.endpoint } : {}),
              active: this.isActive(run),
            },
          }
        : {}),
      ...(this.lastTest ? { lastTest: this.lastTest } : {}),
      canStart,
      ...(problem ? { startProblem: problem } : {}),
    });
  }

  /** Commands run one at a time; each is validated here whatever the renderer checked. */
  runCommand(raw: unknown): Promise<MlxRingCommandResult> {
    const next = this.queue.then(() => this.execute(raw));
    this.queue = next.catch(() => undefined);
    return next;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopRun();
  }

  // ── Commands ──

  private async execute(raw: unknown): Promise<MlxRingCommandResult> {
    const parsed = mlxRingCommandSchema.safeParse(raw);
    if (!parsed.success) return this.fail("The ring command was not valid.");
    const command = parsed.data;
    switch (command.type) {
      case "configure": {
        if (this.isActive(this.run)) return this.fail("Stop the ring group before changing its files or rank.");
        const next: MlxRingSettings = { ...this.settings };
        for (const key of ["groupFilePath", "pskFilePath", "modelDirectory"] as const) {
          const value = command[key];
          if (value === null) delete next[key];
          else if (value !== undefined) next[key] = value;
        }
        if (command.localRanks !== undefined) next.localRanks = command.localRanks;
        if (!(await this.persist(next))) return this.fail("The ring settings could not be saved.");
        await this.inspect();
        return this.ok();
      }
      case "createGroup": {
        if (this.isActive(this.run)) return this.fail("Stop the ring group before creating another group file.");
        const parsedLines = parseMlxRingEndpointLines(command.endpoints);
        if ("problem" in parsedLines) return this.fail(parsedLines.problem);
        const group: MlxRingGroupFile = {
          groupID: command.groupID.trim(),
          ranks: parsedLines.endpoints,
          ...(command.allowLoopback ? { allowLoopback: true } : {}),
        };
        const problem = mlxRingGroupProblem(group);
        if (problem) return this.fail(problem);
        const path = join(this.deps.groupsDirectory, `${group.groupID}.json`);
        try {
          await mkdir(this.deps.groupsDirectory, { recursive: true, mode: 0o700 });
          await this.writeAtomically(path, `${JSON.stringify(group, null, 2)}\n`, 0o644);
        } catch (error) {
          this.deps.logger.warn("[mlx-ring] writing the group file failed", message(error));
          return this.fail("The group file could not be written.");
        }
        if (!(await this.persist({ ...this.settings, groupFilePath: path }))) return this.fail("The ring settings could not be saved.");
        await this.inspect();
        return this.ok();
      }
      case "start":
        return this.start();
      case "stop":
        await this.stopRun();
        return this.ok();
      case "testRequest":
        return this.testRequest(command.prompt, command.maxTokens);
    }
  }

  private startCheck(): { canStart: boolean; problem?: string } {
    if (!this.deps.executablePath) return { canStart: false, problem: "This build has no Orvlet Engine." };
    if (this.isActive(this.run)) return { canStart: false, problem: "The ring group is running." };
    const { group, groupProblem, secret, model } = this.inspection;
    if (!this.settings.groupFilePath) return { canStart: false, problem: "Choose or create a group file." };
    if (!group) return { canStart: false, problem: groupProblem ?? "The group file is not valid." };
    if (!this.settings.pskFilePath) return { canStart: false, problem: "Choose the pairing secret file." };
    if (!secret?.valid) return { canStart: false, problem: secret?.problem ?? "The pairing secret file is not valid." };
    if (!this.settings.modelDirectory) return { canStart: false, problem: "Choose the model folder." };
    if (!model || model.problem) return { canStart: false, problem: model?.problem ?? "The model folder is not valid." };
    const local = this.settings.localRanks;
    if (local === "all" && !group.allLoopback) return { canStart: false, problem: "All ranks can run on this Mac only for an all-loopback group." };
    if (local !== "all" && local >= group.size) return { canStart: false, problem: `This group has ranks 0 to ${group.size - 1}.` };
    if (!group.allLoopback && this.deps.isOffline?.()) return { canStart: false, problem: "Work offline is on; only an all-loopback group can start." };
    return { canStart: true };
  }

  private async start(): Promise<MlxRingCommandResult> {
    await this.inspect();
    const { canStart, problem } = this.startCheck();
    if (!canStart) return this.fail(problem ?? "The ring group cannot start.");
    const group = this.inspection.group!;
    const localRanks = this.settings.localRanks === "all" ? group.ranks.map((rank) => rank.rank) : [this.settings.localRanks];
    const run: Run = { startedAt: this.now(), localRanks, ranks: new Map(), token: randomBytes(32).toString("hex"), stopRequested: false };
    this.run = run;
    this.lastTest = undefined;
    for (const rank of localRanks) this.launch(run, rank);
    this.deps.logger.info(`[mlx-ring] started rank${localRanks.length > 1 ? "s" : ""} ${localRanks.join(", ")} of group ${group.groupID}`);
    return this.ok();
  }

  private launch(run: Run, rank: number): void {
    const settings = this.settings;
    const args = [
      "mlx-ring-serve",
      "--group", settings.groupFilePath!,
      "--rank", String(rank),
      "--psk-file", settings.pskFilePath!,
      "--model-dir", settings.modelDirectory!,
      "--join-timeout", String(JOIN_TIMEOUT_SECONDS),
      ...(rank === 0 ? ["--api-token-file", "-", "--api-port", "0"] : []),
    ];
    const wrapped = wrapWithParentDeathWatchdog(this.deps.executablePath!, args);
    const spawn = this.deps.spawn ?? nodeSpawn;
    const runtime: RankRuntime = { status: { rank, state: "starting" }, exited: Promise.resolve() };
    run.ranks.set(rank, runtime);
    let child: ChildProcess;
    try {
      child = spawn(wrapped.file, [...wrapped.args], {
        env: this.deps.env ?? process.env,
        detached: true,
        shell: false,
        stdio: withParentDeathWatchdogStdio([rank === 0 ? "pipe" : "ignore", "pipe", "pipe"]) as SpawnOptions["stdio"],
      });
    } catch (error) {
      runtime.status = { rank, state: "failed", code: "spawn_failed", message: bounded(message(error), 500) };
      this.emit();
      return;
    }
    attachParentDeathWatchdog(child);
    runtime.child = child;
    if (child.pid) runtime.status = { ...runtime.status, pid: child.pid };
    if (rank === 0) {
      // The token is the first stdin line; it is never in argv, the environment or a log.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(`${run.token}\n`);
    }
    runtime.exited = new Promise<void>((resolve) => {
      child.once("exit", (code, signal) => {
        runtime.child = undefined;
        const status = runtime.status;
        runtime.status = {
          ...status,
          ...(status.state === "failed" ? {} : run.stopRequested ? { state: "stopped" } : { state: "failed", code: status.code ?? "exited", message: status.message ?? "The rank's Engine process ended without a status line." }),
          exitCode: code,
          signal,
        };
        if (rank === 0) run.endpoint = undefined;
        this.deps.logger.info(`[mlx-ring] rank ${rank} exited (${signal ?? `code ${code}`})`);
        this.emit();
        resolve();
      });
    });
    child.once("error", (error) => {
      if (runtime.status.state !== "failed") runtime.status = { ...runtime.status, state: "failed", code: "spawn_failed", message: bounded(error.message, 500) };
      this.emit();
    });
    if (child.stdout) {
      createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => this.statusLine(run, runtime, line));
    }
    // stderr carries library output only; it is drained, not kept, so nothing private lands in Main's log.
    child.stderr?.resume();
    this.emit();
  }

  private statusLine(run: Run, runtime: RankRuntime, line: string): void {
    if (line.length > MAX_STATUS_LINE_CHARS) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const status = runtime.status;
    const failure = mlxRingFailureLineSchema.safeParse(value);
    if (failure.success) {
      // The first failure a rank reports is its reason; later lines do not replace it.
      if (status.state !== "failed") {
        runtime.status = { ...status, state: "failed", code: failure.data.code, message: bounded(failure.data.message, 500) };
        if (status.rank === 0) run.endpoint = undefined;
        this.emit();
      }
      return;
    }
    const parsed = mlxRingEventLineSchema.safeParse(value);
    if (!parsed.success) return;
    const event = parsed.data;
    if (status.state === "failed" || status.state === "stopped") return;
    switch (event.event) {
      case "joined":
        runtime.status = { ...status, state: "joined" };
        break;
      case "loaded":
        runtime.status = {
          ...status,
          state: "loaded",
          ...(event.firstLayer !== undefined && event.endLayerExclusive !== undefined ? { layers: `${event.firstLayer}–${event.endLayerExclusive}` } : {}),
        };
        break;
      case "ready":
        runtime.status = { ...status, state: "ready" };
        if (status.rank === 0 && event.port && event.model) run.endpoint = { baseUrl: `http://127.0.0.1:${event.port}/v1`, model: event.model };
        break;
      case "turn":
        runtime.status = { ...status, state: "serving", ...(event.turn !== undefined ? { turns: event.turn } : {}) };
        break;
      default:
        return;
    }
    this.emit();
  }

  private isActive(run: Run | undefined): boolean {
    return Boolean(run && [...run.ranks.values()].some((runtime) => runtime.child && runtime.child.exitCode === null && runtime.child.signalCode === null));
  }

  private async stopRun(): Promise<void> {
    const run = this.run;
    if (!run) return;
    run.stopRequested = true;
    await Promise.all(
      [...run.ranks.values()].map(async (runtime) => {
        const child = runtime.child;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const pid = child.pid;
        const signalGroup = (signal: NodeJS.Signals) => {
          try {
            if (pid) process.kill(-pid, signal);
          } catch {
            // The group is already gone.
          }
        };
        const force = setTimeout(() => signalGroup("SIGKILL"), this.deps.stopGraceMs ?? MLX_RING_STOP_GRACE_MS);
        signalGroup("SIGTERM");
        await runtime.exited;
        clearTimeout(force);
        signalGroup("SIGKILL");
      }),
    );
    this.emit();
  }

  private async testRequest(prompt: string, maxTokens: number): Promise<MlxRingCommandResult> {
    const run = this.run;
    const endpoint = run?.endpoint;
    const rank0 = run?.ranks.get(0);
    if (!run || !endpoint || !rank0?.child) return this.fail("Rank 0 of this group is not ready on this Mac.");
    const at = this.now();
    try {
      const response = await (this.deps.fetch ?? fetch)(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${run.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: endpoint.model, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens, temperature: 0 }),
        redirect: "error",
        signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new Error("The ring API response exceeded 2 MiB.");
      const body = JSON.parse(text) as Record<string, unknown>;
      if (!response.ok) {
        const error = (body.error ?? {}) as { message?: unknown; code?: unknown };
        this.lastTest = {
          ok: false,
          at,
          error: bounded(typeof error.message === "string" ? error.message : `HTTP ${response.status}`, 500),
          ...(typeof error.code === "string" ? { code: bounded(error.code, 64) } : {}),
        };
        return this.ok();
      }
      this.lastTest = mlxRingTestResult(body, at);
    } catch (error) {
      this.lastTest = { ok: false, at, error: bounded(message(error), 500) };
    }
    return this.ok();
  }

  // ── Inspection ──

  private async inspect(): Promise<void> {
    this.inspection = await inspectMlxRingFiles(this.settings);
  }

  // ── Persistence and state ──

  private async persist(next: MlxRingSettings): Promise<boolean> {
    try {
      const value = mlxRingSettingsSchema.parse(next);
      await mkdir(dirname(this.deps.settingsFilePath), { recursive: true });
      await this.writeAtomically(this.deps.settingsFilePath, `${JSON.stringify(value, null, 2)}\n`, 0o600);
      this.settings = value;
      return true;
    } catch (error) {
      this.deps.logger.warn("[mlx-ring] saving the ring settings failed", message(error));
      return false;
    }
  }

  private async writeAtomically(path: string, text: string, mode: number): Promise<void> {
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, text, { mode });
    await rename(temporary, path);
  }

  private ok(): MlxRingCommandResult {
    this.emit();
    return { ok: true, state: this.getState() };
  }

  private fail(text: string): MlxRingCommandResult {
    return { ok: false, message: bounded(text, 500), state: this.getState() };
  }

  private emit(): void {
    if (this.disposed) return;
    this.deps.onStateChanged?.(this.getState());
  }
}
