/**
 * The one `ollama serve` that Orvlet starts on the user's click with chosen concurrency limits
 * (specs/ollama-server-limits-row-626.md). Electron Main owns it for the whole app: Start and Stop
 * are serialized, every status change is reported through `onStatus`, quit stops it, and the
 * parent-death watchdog ends its process group if Main dies. Nothing here runs at launch, on a
 * timer or after an exit; the only network use is loopback requests to the server's own port.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { homedir } from "node:os";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import {
  OLLAMA_CONFIG_LINE_PLACEHOLDER,
  OLLAMA_MANAGED_SERVER_HOST,
  OLLAMA_MANAGED_SERVER_PORT,
  ollamaServerStartRequestSchema,
  ollamaServerStatusRequestSchema,
  parseOllamaServerConfigLine,
  readOllamaLimitsFromEnvironment,
  redactUrlCredentials,
  type OllamaManagedServerState,
  type OllamaManagedServerStatus,
  type OllamaReportedLimits,
  type OllamaServerLimits,
} from "@orvlet/shared/ollama-managed-server";
import {
  buildOllamaServerEnvironment,
  type EnvironmentReader,
  portAnswers,
  PORT_CHECK_TIMEOUT_MS,
  readVersion,
  resolveOllamaExecutable,
} from "./ollamaManagedServerSetup.js";

export const OLLAMA_READY_TIMEOUT_MS = 30_000;
export const OLLAMA_STOP_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 300;
const LOG_TAIL_LINES = 40;
const LOG_LINE_MAX_CHARS = 500;
const PARTIAL_LINE_MAX_CHARS = 64 * 1024;

export interface OllamaManagedServerDependencies {
  readonly logger: { info(message: string): void; warn(message: string): void };
  /**
   * The user's environment (the login shell's over Main's own); read for each status and start.
   * `fresh` is set for Start and for the page's Refresh (`createLoginShellEnvironmentReader`).
   */
  readonly readEnvironment?: EnvironmentReader;
  readonly homeDirectory?: string;
  /** Tests only; production always uses Ollama's default loopback address. */
  readonly host?: string;
  readonly port?: number;
  readonly fetchImpl?: typeof fetch;
  readonly isExecutable?: (path: string) => Promise<boolean>;
  readonly spawnProcess?: typeof spawn;
  readonly onStatus?: (status: OllamaManagedServerStatus) => void;
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly stopTimeoutMs?: number;
}

export interface OllamaManagedServer {
  /**
   * Main's current state plus the executable and inherited limits found now (no network). The
   * request is validated with `ollamaServerStatusRequestSchema`; `refreshEnvironment` re-reads the
   * user's login-shell environment.
   */
  status(request?: unknown): Promise<OllamaManagedServerStatus>;
  /** Validates the request and starts `ollama serve`; resolves once it answers. */
  start(request: unknown): Promise<OllamaManagedServerStatus>;
  stop(): Promise<OllamaManagedServerStatus>;
  /** Quit: refuses further starts and stops the server. */
  dispose(): Promise<void>;
}

interface Run {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly exited: Promise<void>;
  exit?: string;
  stopRequested: boolean;
}

export function createOllamaManagedServer(dependencies: OllamaManagedServerDependencies): OllamaManagedServer {
  const host = dependencies.host ?? OLLAMA_MANAGED_SERVER_HOST;
  const port = dependencies.port ?? OLLAMA_MANAGED_SERVER_PORT;
  const origin = `http://${host}:${port}`;
  const homeDirectory = dependencies.homeDirectory ?? homedir();
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  const readEnvironment = dependencies.readEnvironment ?? (async () => process.env);
  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const readyTimeoutMs = dependencies.readyTimeoutMs ?? OLLAMA_READY_TIMEOUT_MS;
  const pollIntervalMs = dependencies.pollIntervalMs ?? POLL_INTERVAL_MS;
  const stopTimeoutMs = dependencies.stopTimeoutMs ?? OLLAMA_STOP_TIMEOUT_MS;
  const log = dependencies.logger;

  let state: OllamaManagedServerState = "stopped";
  let run: Run | null = null;
  let limits: OllamaServerLimits | undefined;
  let reported: OllamaReportedLimits | undefined;
  let version: string | undefined;
  let startedAt: string | undefined;
  let message: string | undefined;
  let logTail: string[] = [];
  let executablePath: string | undefined;
  let inherited: OllamaServerLimits = {};
  let disposed = false;
  /** Change limits is stopping the old server; its exit is part of the restart, not a stop. */
  let restarting = false;
  let queue: Promise<unknown> = Promise.resolve();

  const snapshot = (): OllamaManagedServerStatus => ({
    state,
    baseUrl: origin,
    inherited,
    ...(executablePath ? { executablePath } : {}),
    ...(limits ? { limits } : {}),
    ...(reported ? { reported } : {}),
    ...(version ? { version } : {}),
    ...(run?.pid !== undefined && (state === "starting" || state === "running" || state === "stopping") ? { pid: run.pid } : {}),
    ...(startedAt && state === "running" ? { startedAt } : {}),
    ...(message ? { message } : {}),
    ...(state === "failed" && logTail.length > 0 ? { logTail: [...logTail] } : {}),
  });
  const emit = () => {
    try {
      dependencies.onStatus?.(snapshot());
    } catch (error) {
      log.warn(`[ollama-server] status listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const setState = (next: OllamaManagedServerState, nextMessage?: string) => {
    state = next;
    message = nextMessage;
    emit();
  };
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };

  const refreshEnvironment = async (fresh: boolean): Promise<NodeJS.ProcessEnv> => {
    const environment = await readEnvironment({ fresh });
    executablePath = await resolveOllamaExecutable(environment, homeDirectory, dependencies.isExecutable);
    inherited = readOllamaLimitsFromEnvironment(environment);
    return environment;
  };

  const ensurePortFree = async () => {
    if (!(await portAnswers(host, port))) return;
    const answer = await readVersion(fetchImpl, origin, PORT_CHECK_TIMEOUT_MS);
    throw new Error(
      answer !== undefined
        ? `An Ollama server (version ${answer}) is already running at ${origin}. Quit it first (for the Ollama app, choose Quit Ollama from its menu bar icon), then start it here: Ollama reads these limits only when it starts.`
        : `Another program is using port ${port} on this Mac, so Ollama cannot start there.`,
    );
  };

  const launch = (executable: string, environment: NodeJS.ProcessEnv): Run => {
    const command = wrapWithParentDeathWatchdog(executable, ["serve"], { platform: process.platform });
    const child = spawnProcess(command.file, [...command.args], {
      detached: command.wrapped,
      env: environment,
      shell: false,
      windowsHide: true,
      stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as SpawnOptions["stdio"],
    });
    if (command.wrapped) attachParentDeathWatchdog(child);
    let finish!: () => void;
    const current: Run = {
      child,
      pid: child.pid,
      exited: new Promise<void>((resolve) => (finish = resolve)),
      stopRequested: false,
    };
    const keep = (line: string) => {
      logTail.push(line.length > LOG_LINE_MAX_CHARS ? `${line.slice(0, LOG_LINE_MAX_CHARS)}…` : line);
      if (logTail.length > LOG_TAIL_LINES) logTail = logTail.slice(-LOG_TAIL_LINES);
    };
    const onLine = (line: string) => {
      const config = parseOllamaServerConfigLine(line);
      if (config) {
        if (run === current) {
          reported = config;
          if (state === "running") emit();
        }
        // The configuration line also lists proxy URLs and the models folder: only the three
        // values are kept, never the line.
        keep(OLLAMA_CONFIG_LINE_PLACEHOLDER);
        return;
      }
      keep(redactUrlCredentials(line));
    };
    for (const stream of [child.stdout, child.stderr]) {
      let partial = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        partial += chunk;
        let newline = partial.indexOf("\n");
        while (newline !== -1) {
          onLine(partial.slice(0, newline).replace(/\r$/, ""));
          partial = partial.slice(newline + 1);
          newline = partial.indexOf("\n");
        }
        if (partial.length > PARTIAL_LINE_MAX_CHARS) {
          onLine(partial);
          partial = "";
        }
      });
    }
    const settle = (exit: string) => {
      if (current.exit !== undefined) return;
      current.exit = exit;
      finish();
      if (run !== current) return;
      run = null;
      if (current.stopRequested) {
        log.info(`[ollama-server] stopped (${exit})`);
        // A start that gave up, and Change limits restarting the server, report their own state.
        if (state !== "starting" && !restarting) setState("stopped");
      } else if (state === "running") {
        log.warn(`[ollama-server] stopped unexpectedly (${exit})`);
        setState("failed", `Ollama stopped unexpectedly (${exit}).`);
      }
    };
    child.once("exit", (code, signal) => settle(code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`));
    child.once("error", (error) => settle(`could not start: ${error.message}`));
    return current;
  };

  const terminate = async (current: Run) => {
    current.stopRequested = true;
    if (current.exit !== undefined) return;
    signal(current, "SIGTERM", false);
    await within(current.exited, stopTimeoutMs);
    if (current.exit !== undefined) return;
    log.warn(`[ollama-server] did not stop within ${stopTimeoutMs} ms; ending its process group`);
    signal(current, "SIGKILL", true);
    await within(current.exited, 2_000);
  };

  const waitUntilReady = async (current: Run) => {
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      if (disposed) {
        // Quit began while Ollama was starting: stop it here, never report it running.
        await terminate(current);
        throw new Error(QUITTING_STOPPED);
      }
      if (current.exit !== undefined) throw new Error(`Ollama exited before it was ready (${current.exit}).`);
      const answer = await readVersion(fetchImpl, origin, Math.min(1_000, Math.max(100, deadline - Date.now())));
      if (answer !== undefined && current.exit === undefined && !disposed) return answer;
      if (Date.now() >= deadline) {
        await terminate(current);
        const seconds = Math.max(1, Math.round(readyTimeoutMs / 1000));
        throw new Error(`Ollama did not answer within ${seconds} ${seconds === 1 ? "second" : "seconds"}.`);
      }
      await within(current.exited, pollIntervalMs);
    }
  };

  /**
   * Everything before the spawn: Change limits stops the old server, then the environment and the
   * port are checked. Quit is re-checked after every wait, so nothing is spawned once it began.
   */
  const prepareStart = async (replaceRunning: boolean): Promise<NodeJS.ProcessEnv> => {
    if (disposed) throw new Error(QUITTING_NOT_STARTED);
    const previous = run && (state === "starting" || state === "running") ? run : null;
    if (previous && !replaceRunning) {
      throw new Error("Orvlet's Ollama server is already running. Use Change limits to restart it with other limits.");
    }
    try {
      if (previous) {
        restarting = true;
        setState("stopping");
        await terminate(previous);
        restarting = false;
      }
      const environment = await refreshEnvironment(true);
      if (disposed) throw new Error(QUITTING_NOT_STARTED);
      if (!executablePath) throw new Error("The ollama command was not found. Install Ollama, then try again.");
      await ensurePortFree();
      if (disposed) throw new Error(QUITTING_NOT_STARTED);
      return environment;
    } catch (error) {
      restarting = false;
      // Change limits already stopped Orvlet's server: say why none runs now instead of keeping
      // "stopping" (or reporting a deliberate stop).
      if (previous) {
        if (disposed) setState("stopped");
        else {
          const reason = error instanceof Error ? error.message : String(error);
          log.warn(`[ollama-server] restart failed: ${reason}`);
          setState("failed", reason);
        }
      }
      throw error;
    }
  };

  return {
    async status(request) {
      const parsed = ollamaServerStatusRequestSchema.safeParse(request ?? {});
      if (!parsed.success) throw new Error("Invalid Ollama server status request.");
      await refreshEnvironment(parsed.data.refreshEnvironment === true);
      return snapshot();
    },

    start(request) {
      const parsed = ollamaServerStartRequestSchema.safeParse(request);
      if (!parsed.success) {
        return Promise.reject(new Error("Enter whole numbers within the shown ranges, or leave a field empty."));
      }
      return serialize(async () => {
        const environment = await prepareStart(parsed.data.replaceRunning === true);
        if (!executablePath) throw new Error("The ollama command was not found. Install Ollama, then try again.");
        limits = parsed.data.limits;
        reported = undefined;
        version = undefined;
        startedAt = undefined;
        logTail = [];
        const current = launch(executablePath, buildOllamaServerEnvironment(environment, limits, { host, port, homeDirectory }));
        run = current;
        log.info(`[ollama-server] starting ${executablePath} serve pid=${current.pid ?? "unknown"} limits=${JSON.stringify(limits)}`);
        setState("starting");
        try {
          version = await waitUntilReady(current);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (run === current) run = null;
          log.warn(`[ollama-server] start failed: ${reason}`);
          // Quit is not a failure of Ollama; the server it began was stopped.
          if (disposed) setState("stopped");
          else setState("failed", reason);
          throw error;
        }
        startedAt = new Date().toISOString();
        log.info(`[ollama-server] running version=${version} pid=${current.pid ?? "unknown"}`);
        setState("running");
        return snapshot();
      });
    },

    stop() {
      return serialize(async () => {
        if (run) {
          setState("stopping");
          await terminate(run);
        } else if (state !== "stopped") {
          setState("stopped");
        }
        return snapshot();
      });
    },

    async dispose() {
      disposed = true;
      const current = run;
      if (current) await terminate(current);
      // A start in progress re-checks quit after each wait and stops what it began.
      await queue;
      if (run) await terminate(run);
    },
  };
}

const QUITTING_NOT_STARTED = "Orvlet is quitting; the Ollama server was not started.";
const QUITTING_STOPPED = "Orvlet is quitting; the Ollama server was stopped.";

function signal(current: Run, name: NodeJS.Signals, group: boolean): void {
  try {
    if (group && current.pid !== undefined) process.kill(-current.pid, name);
    else current.child.kill(name);
  } catch {
    // Already gone.
  }
}

/** Waits for `promise` or `ms`, whichever comes first, and clears the timer either way. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
