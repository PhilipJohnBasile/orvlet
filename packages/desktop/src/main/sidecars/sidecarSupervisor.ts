// Sidecars (specs/sidecars.md): Main supervises the programs the user added in Settings. This class
// is the single owner of their runtime state: it reads and writes `sidecars.json`, starts each
// sidecar in its own process group behind the parent-death watchdog, restarts services with the
// shared backoff, runs scheduled ones at their cron times, keeps the last output lines in memory and
// reports state. Electron-free, so tests run it with real child processes.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createInterface } from "node:readline";
import { attachParentDeathWatchdog, withParentDeathWatchdogStdio, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { RestartBackoff } from "@orvlet/shared/restart-backoff";
import {
  SIDECAR_MAX_LOG_LINES,
  SIDECAR_STOP_GRACE_MS,
  SIDECARS_MAX,
  boundSidecarLogLine,
  sidecarsCommandSchema,
  sidecarsStateSchema,
  type SidecarDefinition,
  type SidecarExit,
  type SidecarsCommandResult,
  type SidecarsState,
  type SidecarStatus,
} from "@orvlet/shared/sidecars";
import { SidecarStore } from "./sidecarStore.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
/** Longest single timer; later cron times are re-armed. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Output changes reach the windows at most this often, with the last lines only. */
const STATE_THROTTLE_MS = 500;
const STATE_LOG_LINES = 50;

export interface SidecarSupervisorDeps {
  store: SidecarStore;
  /** The environment every sidecar gets before its own `env` (specs/sidecars.md, "Environment"). */
  baseEnv: () => Record<string, string>;
  defaultCwd: string;
  cron: { isValid(expr: string): boolean; next(expr: string, from: number): number | null };
  logger: Logger;
  onStateChanged?: (state: SidecarsState) => void;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  now?: () => number;
  backoff?: ConstructorParameters<typeof RestartBackoff>[0];
  stopGraceMs?: number;
}

interface Runtime {
  child?: ChildProcess;
  startedAt?: number;
  lastExit?: SidecarExit;
  restarts: number;
  nextRunAt?: number;
  logs: string[];
  backoff: RestartBackoff;
  blocked: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** The exit of the current child was asked for (stop, restart, quit). */
  stopping?: Promise<void>;
  stopRequested: boolean;
}

export class SidecarSupervisor {
  private definitions: SidecarDefinition[] = [];
  private readonly runtimes = new Map<string, Runtime>();
  private error: string | undefined;
  private disposed = false;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: SidecarSupervisorDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Reads the file and starts every enabled sidecar. An unreadable file starts nothing. */
  async initialize(): Promise<void> {
    const loaded = await this.deps.store.read();
    if (!loaded.ok) {
      this.error = loaded.message;
      this.deps.logger.warn("[sidecars] the sidecars file could not be read; nothing was started");
      this.emit();
      return;
    }
    this.definitions = loaded.sidecars;
    for (const definition of this.definitions) this.activate(definition);
    this.emit();
  }

  getState(): SidecarsState {
    return sidecarsStateSchema.parse({
      sidecars: this.definitions.map((definition) => {
        const runtime = this.runtime(definition.id);
        return {
          // Environment values stay in Main; windows see the names only (specs/sidecars.md).
          definition: { ...definition, env: Object.fromEntries(Object.keys(definition.env).map((name) => [name, ""])) },
          status: this.statusOf(definition, runtime),
          ...(runtime.child?.pid && runtime.child.exitCode === null && runtime.child.signalCode === null ? { pid: runtime.child.pid } : {}),
          ...(runtime.child && runtime.startedAt !== undefined ? { startedAt: runtime.startedAt } : {}),
          ...(runtime.lastExit ? { lastExit: runtime.lastExit } : {}),
          restarts: runtime.restarts,
          ...(runtime.nextRunAt !== undefined && definition.kind === "scheduled" && definition.enabled ? { nextRunAt: runtime.nextRunAt } : {}),
          logs: runtime.logs.slice(-STATE_LOG_LINES),
        };
      }),
      ...(this.error ? { error: this.error } : {}),
    });
  }

  async runCommand(input: unknown): Promise<SidecarsCommandResult> {
    const parsed = sidecarsCommandSchema.safeParse(input);
    if (!parsed.success) return this.fail("The sidecar settings are not valid.");
    if (this.error) return this.fail("The sidecars file could not be read, so Orvlet does not change it.");
    const command = parsed.data;
    if (command.type === "save") {
      // An empty value of a variable the stored sidecar has keeps the stored value ("leave empty to keep").
      const stored = this.definitions.find((existing) => existing.id === command.sidecar.id);
      const sidecar = {
        ...command.sidecar,
        env: Object.fromEntries(
          Object.entries(command.sidecar.env).map(([name, value]) => [name, value === "" && stored?.env[name] !== undefined ? stored.env[name]! : value]),
        ),
      };
      if (sidecar.schedule !== undefined && !this.deps.cron.isValid(sidecar.schedule)) {
        return this.fail("The schedule is not a valid cron expression.");
      }
      const index = this.definitions.findIndex((existing) => existing.id === sidecar.id);
      if (index === -1 && this.definitions.length >= SIDECARS_MAX) return this.fail(`At most ${SIDECARS_MAX} sidecars.`);
      const next = index === -1 ? [...this.definitions, sidecar] : this.definitions.map((existing, at) => (at === index ? sidecar : existing));
      if (!(await this.persist(next))) return this.fail("Orvlet could not save the sidecars file.");
      await this.deactivate(sidecar.id);
      this.runtime(sidecar.id).backoff.reset();
      this.runtime(sidecar.id).blocked = false;
      this.activate(sidecar);
      return this.ok();
    }
    const definition = this.definitions.find((existing) => existing.id === command.id);
    if (!definition) return this.fail("There is no such sidecar.");
    const runtime = this.runtime(definition.id);
    switch (command.type) {
      case "remove": {
        await this.deactivate(definition.id);
        if (!(await this.persist(this.definitions.filter((existing) => existing.id !== definition.id)))) {
          return this.fail("Orvlet could not save the sidecars file.");
        }
        this.runtimes.delete(definition.id);
        return this.ok();
      }
      case "stop":
        this.clearTimer(runtime);
        await this.stopChild(runtime);
        return this.ok();
      case "start":
      case "restart":
        if (definition.kind !== "service") return this.fail("Use Run now for a scheduled sidecar.");
        this.clearTimer(runtime);
        await this.stopChild(runtime);
        runtime.backoff.reset();
        runtime.blocked = false;
        this.launch(definition);
        return this.ok();
      case "runNow":
        if (definition.kind !== "scheduled") return this.fail("Run now is for scheduled sidecars.");
        if (this.isRunning(runtime)) return this.fail("This sidecar is already running.");
        this.launch(definition);
        return this.ok();
    }
  }

  /** Stops every sidecar (quit, Delete All Data). */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.stateTimer) clearTimeout(this.stateTimer);
    await Promise.all(
      [...this.runtimes.values()].map(async (runtime) => {
        this.clearTimer(runtime);
        await this.stopChild(runtime);
      }),
    );
  }

  // ── Lifecycle ──

  private activate(definition: SidecarDefinition): void {
    if (this.disposed || !definition.enabled) return;
    if (definition.kind === "service") this.launch(definition);
    else this.arm(definition);
  }

  private async deactivate(id: string): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    this.clearTimer(runtime);
    runtime.nextRunAt = undefined;
    await this.stopChild(runtime);
  }

  private arm(definition: SidecarDefinition): void {
    const runtime = this.runtime(definition.id);
    this.clearTimer(runtime);
    const next = definition.schedule ? this.deps.cron.next(definition.schedule, this.now()) : null;
    runtime.nextRunAt = next ?? undefined;
    if (next === null) return;
    const delay = Math.max(0, next - this.now());
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      const current = this.definitions.find((existing) => existing.id === definition.id);
      if (!current || !current.enabled || this.disposed) return;
      if (delay > MAX_TIMER_MS) return this.arm(current);
      if (this.isRunning(runtime)) {
        this.appendLog(runtime, `[orvlet] ${new Date(next).toISOString()}: still running; this run was skipped.`);
      } else {
        this.launch(current);
      }
      this.arm(current);
    }, Math.min(delay, MAX_TIMER_MS));
    runtime.timer.unref?.();
    this.emit();
  }

  private launch(definition: SidecarDefinition): void {
    if (this.disposed) return;
    const runtime = this.runtime(definition.id);
    if (this.isRunning(runtime)) return;
    const env = { ...this.deps.baseEnv(), ...definition.env, ORVLET_SIDECAR_ID: definition.id, ORVLET_SIDECAR_NAME: definition.name };
    const wrapped = wrapWithParentDeathWatchdog(definition.command, definition.args);
    const spawn = this.deps.spawn ?? nodeSpawn;
    let child: ChildProcess;
    try {
      child = spawn(wrapped.file, [...wrapped.args], {
        cwd: definition.cwd ?? this.deps.defaultCwd,
        env,
        detached: true,
        shell: false,
        stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as SpawnOptions["stdio"],
      });
    } catch (error) {
      this.appendLog(runtime, `[orvlet] could not start: ${error instanceof Error ? error.message : String(error)}`);
      this.onExit(definition, runtime, { code: null, signal: null, at: this.now() }, this.now());
      return;
    }
    attachParentDeathWatchdog(child);
    const startedAt = this.now();
    runtime.child = child;
    runtime.startedAt = startedAt;
    runtime.stopRequested = false;
    this.deps.logger.info(`[sidecars] started “${definition.name}”`);
    for (const [stream, prefix] of [
      [child.stdout, ""],
      [child.stderr, "[stderr] "],
    ] as const) {
      if (!stream) continue;
      createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (line) => this.appendLog(runtime, `${prefix}${line}`));
    }
    child.once("error", (error) => this.appendLog(runtime, `[orvlet] ${error.message}`));
    child.once("exit", (code, signal) => {
      if (runtime.child !== child) return;
      runtime.child = undefined;
      this.onExit(definition, runtime, { code, signal, at: this.now() }, startedAt);
    });
    this.emit();
  }

  private onExit(definition: SidecarDefinition, runtime: Runtime, exit: SidecarExit, startedAt: number): void {
    runtime.lastExit = exit;
    const requested = runtime.stopRequested;
    runtime.stopRequested = false;
    this.deps.logger.info(`[sidecars] “${definition.name}” exited (${exit.signal ?? `code ${exit.code}`})`);
    const current = this.definitions.find((existing) => existing.id === definition.id);
    if (!current || requested || this.disposed || current.kind !== "service" || !current.enabled) {
      this.emit();
      return;
    }
    const failed = exit.code !== 0 || exit.signal !== null;
    if (current.restart === "never" || (current.restart === "on-failure" && !failed)) {
      this.emit();
      return;
    }
    const blocked = runtime.backoff.recordExit({ startedAt, endedAt: exit.at, unexpected: true });
    const decision = runtime.backoff.nextStart();
    if (blocked || decision.kind === "blocked") {
      runtime.blocked = true;
      this.appendLog(runtime, "[orvlet] stopped after repeated failures. Press Start to try again.");
      this.emit();
      return;
    }
    runtime.restarts += 1;
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      const latest = this.definitions.find((existing) => existing.id === definition.id);
      if (latest?.enabled && latest.kind === "service") this.launch(latest);
    }, decision.delayMs);
    runtime.timer.unref?.();
    this.emit();
  }

  private stopChild(runtime: Runtime): Promise<void> {
    const child = runtime.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    if (runtime.stopping) return runtime.stopping;
    runtime.stopRequested = true;
    runtime.stopping = new Promise<void>((resolve) => {
      const pid = child.pid;
      const signalGroup = (signal: NodeJS.Signals) => {
        try {
          if (pid) process.kill(-pid, signal);
        } catch {
          // The group is already gone.
        }
      };
      const force = setTimeout(() => signalGroup("SIGKILL"), this.deps.stopGraceMs ?? SIDECAR_STOP_GRACE_MS);
      child.once("exit", () => {
        clearTimeout(force);
        // Anything the sidecar left in its group ends with it.
        signalGroup("SIGKILL");
        resolve();
      });
      signalGroup("SIGTERM");
    }).finally(() => {
      runtime.stopping = undefined;
    });
    return runtime.stopping;
  }

  // ── State ──

  private runtime(id: string): Runtime {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = { restarts: 0, logs: [], backoff: new RestartBackoff(this.deps.backoff ?? {}, { now: this.now }), blocked: false, stopRequested: false };
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  private isRunning(runtime: Runtime): boolean {
    return Boolean(runtime.child && runtime.child.exitCode === null && runtime.child.signalCode === null);
  }

  private statusOf(definition: SidecarDefinition, runtime: Runtime): SidecarStatus {
    if (this.isRunning(runtime)) return "running";
    if (runtime.blocked) return "blocked";
    if (!definition.enabled) return "disabled";
    if (runtime.timer && definition.kind === "service") return "waiting";
    if (definition.kind === "scheduled" && runtime.nextRunAt !== undefined) return "scheduled";
    return "stopped";
  }

  private clearTimer(runtime: Runtime): void {
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = undefined;
  }

  private appendLog(runtime: Runtime, line: string): void {
    runtime.logs.push(boundSidecarLogLine(line));
    if (runtime.logs.length > SIDECAR_MAX_LOG_LINES) runtime.logs.splice(0, runtime.logs.length - SIDECAR_MAX_LOG_LINES);
    this.emit(true);
  }

  private async persist(next: SidecarDefinition[]): Promise<boolean> {
    try {
      await this.deps.store.write(next);
      this.definitions = next;
      return true;
    } catch (error) {
      this.deps.logger.warn("[sidecars] saving failed", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private ok(): SidecarsCommandResult {
    this.emit();
    return { ok: true, state: this.getState() };
  }

  private fail(message: string): SidecarsCommandResult {
    return { ok: false, message, state: this.getState() };
  }

  private emit(throttled = false): void {
    const notify = this.deps.onStateChanged;
    if (!notify || this.disposed) return;
    if (!throttled) {
      if (this.stateTimer) clearTimeout(this.stateTimer);
      this.stateTimer = undefined;
      notify(this.getState());
      return;
    }
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      if (!this.disposed) notify(this.getState());
    }, STATE_THROTTLE_MS);
    this.stateTimer.unref?.();
  }
}
