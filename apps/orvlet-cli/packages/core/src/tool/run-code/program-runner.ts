// Starts a RunCode program in its own contained process and bridges its tool calls to the
// executor (specs/programmatic-tool-calling.md). The process speaks one JSON object per line over
// stdio; every message is validated here, and anything unexpected ends the program.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, constants as fsConstants } from "node:fs/promises";
import type { NestedToolCallResult, NestedToolDescriptor } from "../types.js";
import type { ModelsClassifyPort } from "../context-support-types.js";
import { PROGRAM_PROCESS_SOURCE, PROGRAM_SEATBELT_PROFILE } from "./child-source.js";
import { createClassifyHandler } from "./classify-bridge.js";
import { isRecord, lastLine, readProgramError, type ProgramError } from "./program-runner-helpers.js";

export type { ProgramError };

export const PROGRAM_MAX_CONCURRENT_CALLS = 4;
export const PROGRAM_MAX_CALLS = 200;
export const PROGRAM_HEAP_LIMIT_MB = 256;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/**
 * The program's output limit, enforced here too: the program can replace the built-ins its
 * context uses to count output, so the count inside the process alone is not a bound.
 */
const MAX_OUTPUT_CHARS = 1_048_576;
const MAX_STDERR_CHARS = 8_000;
/**
 * Waiting allowance of the wall-clock limit: a program may take `timeoutMs` plus this long in
 * total. The paused limit alone would let a program compute while an approval prompt stays open
 * (specs/programmatic-tool-calling.md).
 */
export const PROGRAM_WAIT_ALLOWANCE_MS = 10 * 60_000;
const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";
const TIMER_TICK_MS = 50;

export interface ProgramRunOutcome {
  status: "completed" | "failed" | "cancelled" | "timed_out";
  /** Printed output, one entry per print/console call. */
  output: string[];
  /** Characters of output the program printed beyond its 1 MB limit. */
  droppedChars: number;
  /** The return value as shown to the model (absent when the program returned nothing). */
  value?: string;
  error?: ProgramError;
  calls: NestedToolCallResult[];
}

export interface ProgramProcessCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface RunProgramOptions {
  /** Transpiled program: a JavaScript async function expression. */
  code: string;
  tools: readonly NestedToolDescriptor[];
  /** Generated TypeScript declarations by tool name, plus `*` for all. */
  declarations: Record<string, string>;
  /** The program's own running time; time waiting for tool calls is not counted. */
  timeoutMs: number;
  /**
   * Total time from start, waiting included; defaults to `timeoutMs` plus
   * {@link PROGRAM_WAIT_ALLOWANCE_MS}. Overridden by tests.
   */
  wallClockMs?: number;
  signal: AbortSignal;
  callTool: (name: string, input: unknown, signal: AbortSignal) => Promise<NestedToolCallResult>;
  /** Overrides the process command (tests). */
  command?: ProgramProcessCommand;
  /** Observes the started process id (tests). */
  onSpawn?: (pid: number | undefined) => void;
  /**
   * Remote code mode (specs/remote-code-mode.md): the process runs on a runner started with
   * `--orvlet-code-host`, and the program gets read-only `host.*` access to the runner folder.
   */
  host?: boolean;
  /** Session classify backend for `models.classify()` (row 3401); absent fails closed. */
  modelsClassifyBackend?: ModelsClassifyPort;
}

/** The command that starts the contained program process on this platform. */
export async function resolveProgramProcessCommand(): Promise<ProgramProcessCommand> {
  const nodeArgs = [
    "--permission",
    "--disallow-code-generation-from-strings",
    `--max-old-space-size=${PROGRAM_HEAP_LIMIT_MB}`,
    "-e",
    PROGRAM_PROCESS_SOURCE,
  ];
  // The desktop agent runs inside Electron; this makes its executable behave as plain Node.
  const env = { ELECTRON_RUN_AS_NODE: "1" };
  if (process.platform === "darwin") {
    try {
      await access(SANDBOX_EXEC_PATH, fsConstants.X_OK);
    } catch {
      throw new Error(
        "RunCode needs the macOS sandbox (/usr/bin/sandbox-exec) to contain the program, and it is not available.",
      );
    }
    return {
      command: SANDBOX_EXEC_PATH,
      args: ["-p", PROGRAM_SEATBELT_PROFILE, process.execPath, ...nodeArgs],
      env,
    };
  }
  return { command: process.execPath, args: nodeArgs, env };
}

/** Whether this process can start a separate Node runtime (not a single-file executable). */
export function canRunPrograms(): boolean {
  try {
    const getBuiltinModule = (
      process as unknown as { getBuiltinModule?: (id: string) => { isSea?: () => boolean } | undefined }
    ).getBuiltinModule;
    return getBuiltinModule?.("node:sea")?.isSea?.() !== true;
  } catch {
    return true;
  }
}

export async function runProgram(options: RunProgramOptions): Promise<ProgramRunOutcome> {
  if (options.signal.aborted) {
    return { status: "cancelled", output: [], droppedChars: 0, calls: [] };
  }
  const command = options.command ?? (await resolveProgramProcessCommand());
  const child = spawn(command.command, command.args, {
    env: command.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  options.onSpawn?.(child.pid);
  return (await bridgeProgram(child, options, { persistent: false, first: true })).outcome;
}

/**
 * A persistent program process (specs/programmatic-tool-calling.md, "Persistent kernels"): cells
 * run one at a time in the same context; a cell that fails at the process level ends the kernel.
 */
export class ProgramKernel {
  private child: ChildProcessWithoutNullStreams | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private cells = 0;
  lastUsed = Date.now();

  constructor(private readonly command?: ProgramProcessCommand) {}

  get alive(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Runs one cell; cells of a kernel wait for each other. */
  run(options: RunProgramOptions): Promise<ProgramRunOutcome & { cell: number; fresh: boolean; kernelEnded: boolean }> {
    const next = this.chain.then(() => this.runNow(options));
    this.chain = next.catch(() => undefined);
    return next;
  }

  end(): void {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }

  private async runNow(options: RunProgramOptions): Promise<ProgramRunOutcome & { cell: number; fresh: boolean; kernelEnded: boolean }> {
    this.lastUsed = Date.now();
    if (options.signal.aborted) return { status: "cancelled", output: [], droppedChars: 0, calls: [], cell: this.cells, fresh: false, kernelEnded: false };
    let fresh = false;
    if (!this.alive) {
      const command = options.command ?? this.command ?? (await resolveProgramProcessCommand());
      const child = spawn(command.command, command.args, { env: command.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) as ChildProcessWithoutNullStreams;
      child.stdin.on("error", () => undefined);
      options.onSpawn?.(child.pid);
      this.child = child;
      this.cells = 0;
      fresh = true;
    }
    const child = this.child!;
    this.cells += 1;
    const { outcome, alive } = await bridgeProgram(child, options, { persistent: true, first: fresh });
    this.lastUsed = Date.now();
    if (!alive) this.end();
    return { ...outcome, cell: this.cells, fresh, kernelEnded: !alive };
  }
}

function bridgeProgram(
  child: ChildProcessWithoutNullStreams,
  options: RunProgramOptions,
  mode: { persistent: boolean; first: boolean },
): Promise<{ outcome: ProgramRunOutcome; alive: boolean }> {
  const allowed = new Set(options.tools.map((tool) => tool.name));
  const output: string[] = [];
  const calls: NestedToolCallResult[] = [];
  const callsController = new AbortController();
  const queue: Array<() => void> = [];
  let running = 0;
  let requested = 0;
  let inFlight = 0;
  let stdoutBuffer = "";
  let outputChars = 0;
  let droppedOutputChars = 0;
  let stderr = "";
  let settled = false;
  let elapsedMs = 0;
  let lastTick = Date.now();
  const startedAt = lastTick;
  const wallClockMs = options.wallClockMs ?? options.timeoutMs + PROGRAM_WAIT_ALLOWANCE_MS;

  let programReported = false;
  return new Promise<{ outcome: ProgramRunOutcome; alive: boolean }>((resolve) => {
    const settle = (outcome: Omit<ProgramRunOutcome, "output" | "calls">) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      options.signal.removeEventListener("abort", onAbort);
      callsController.abort();
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
      // A kernel survives a cell that its program finished (even with an exception); anything
      // else (timeout, stop, limits, protocol errors) ends it.
      const keep = mode.persistent && programReported && child.exitCode === null && child.signalCode === null;
      if (!keep && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve({
        outcome: {
          ...outcome,
          droppedChars: Math.max(outcome.droppedChars, droppedOutputChars),
          output,
          calls: [...calls],
        },
        alive: keep,
      });
    };

    // The program's own running time: paused while a tool call is in flight.
    const timer = setInterval(() => {
      const now = Date.now();
      if (inFlight === 0) elapsedMs += now - lastTick;
      lastTick = now;
      if (elapsedMs > options.timeoutMs) {
        settle({
          status: "timed_out",
          droppedChars: 0,
          error: {
            name: "TimeoutError",
            message: `The program ran longer than ${options.timeoutMs} ms (time spent waiting for tool calls not counted).`,
          },
        });
        return;
      }
      // The program keeps running while its calls wait; the wall clock bounds that too.
      const totalMs = now - startedAt;
      if (totalMs > wallClockMs) {
        settle({
          status: "timed_out",
          droppedChars: 0,
          error: {
            name: "TimeoutError",
            message: `The program ran longer than ${wallClockMs} ms in total, including ${Math.max(0, totalMs - elapsedMs)} ms of waiting for tool calls.`,
          },
        });
      }
    }, TIMER_TICK_MS);

    const onAbort = () =>
      settle({
        status: "cancelled",
        droppedChars: 0,
        error: { name: "AbortError", message: "The program was stopped." },
      });
    options.signal.addEventListener("abort", onAbort, { once: true });

    const protocolError = (message: string) =>
      settle({ status: "failed", droppedChars: 0, error: { name: "ProtocolError", message } });

    const send = (message: unknown) => {
      if (settled || child.stdin.destroyed) return;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    const pump = () => {
      while (running < PROGRAM_MAX_CONCURRENT_CALLS && queue.length > 0) {
        running += 1;
        queue.shift()!();
      }
    };

    const handleCall = (id: string, tool: string, input: unknown) => {
      requested += 1;
      if (!allowed.has(tool)) {
        send({ kind: "result", id, ok: false, tool, text: `Tool ${tool} is not available to this program.` });
        return;
      }
      if (requested > PROGRAM_MAX_CALLS) {
        send({
          kind: "result",
          id,
          ok: false,
          tool,
          text: `A program may make at most ${PROGRAM_MAX_CALLS} tool calls.`,
        });
        return;
      }
      inFlight += 1;
      queue.push(() => {
        void options
          .callTool(tool, input, callsController.signal)
          .then(
            (result) => result,
            (error: unknown): NestedToolCallResult => ({
              ok: false,
              toolName: tool,
              text: error instanceof Error ? error.message : String(error),
              durationMs: 0,
            }),
          )
          .then((result) => {
            inFlight -= 1;
            running -= 1;
            lastTick = Date.now();
            if (settled) return;
            calls.push(result);
            send({ kind: "result", id, ok: result.ok, tool, text: result.text });
            pump();
          });
      });
      pump();
    };

    const handleClassify = createClassifyHandler({
      backend: options.modelsClassifyBackend,
      signal: callsController.signal,
      send,
      pump,
      queue,
      maxCalls: PROGRAM_MAX_CALLS,
      begin: () => {
        requested += 1;
        if (requested > PROGRAM_MAX_CALLS) return false;
        inFlight += 1;
        return true;
      },
      end: () => {
        inFlight -= 1;
        running -= 1;
        lastTick = Date.now();
      },
      isSettled: () => settled,
    });

    const handleLine = (line: string) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        protocolError("The program process sent an invalid message.");
        return;
      }
      if (!isRecord(message)) {
        protocolError("The program process sent an invalid message.");
        return;
      }
      switch (message.kind) {
        case "log":
          if (typeof message.text !== "string") return protocolError("Invalid output message.");
          if (outputChars + message.text.length + 1 > MAX_OUTPUT_CHARS) {
            droppedOutputChars += message.text.length + 1;
            return;
          }
          outputChars += message.text.length + 1;
          output.push(message.text);
          return;
        case "call":
          if (typeof message.id !== "string" || message.id.length > 32 || typeof message.tool !== "string") {
            return protocolError("Invalid tool call message.");
          }
          handleCall(message.id, message.tool, message.input);
          return;
        case "classify":
          if (typeof message.id !== "string" || message.id.length > 32) {
            return protocolError("Invalid classify message.");
          }
          handleClassify(message.id, message.request);
          return;
        case "complete": {
          programReported = message.fatal !== true;
          const droppedChars = typeof message.droppedBytes === "number" ? message.droppedBytes : 0;
          if (message.ok === true) {
            settle({
              status: "completed",
              droppedChars,
              ...(typeof message.value === "string" ? { value: message.value } : {}),
            });
          } else {
            settle({ status: "failed", droppedChars, error: readProgramError(message.error) });
          }
          return;
        }
        default:
          protocolError("The program process sent an unknown message.");
      }
    };

    child.stdout.setEncoding("utf8");
    const onStdout = (chunk: string) => {
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > MAX_LINE_BYTES && !stdoutBuffer.includes("\n")) {
        protocolError("The program process sent a message that is too large.");
        return;
      }
      let index: number;
      while (!settled && (index = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line.trim().length > 0) handleLine(line);
      }
    };
    child.stdout.on("data", onStdout);
    child.stderr.setEncoding("utf8");
    const onStderr = (chunk: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
    };
    child.stderr.on("data", onStderr);
    child.stdin.on("error", () => undefined);
    const onError = (error: Error) =>
      settle({
        status: "failed",
        droppedChars: 0,
        error: { name: "Error", message: `The program process could not start: ${error.message}` },
      });
    child.on("error", onError);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const outOfMemory = /heap out of memory|allocation failed/iu.test(stderr);
      settle({
        status: "failed",
        droppedChars: 0,
        error: {
          name: outOfMemory ? "RangeError" : "Error",
          message: outOfMemory
            ? `The program ran out of memory (limit ${PROGRAM_HEAP_LIMIT_MB} MB).`
            : `The program process ended unexpectedly (${signal ?? `exit code ${code}`}).${stderr.trim() ? ` ${lastLine(stderr)}` : ""}`,
        },
      });
    };
    child.on("exit", onExit);

    send({
      kind: mode.first ? "start" : "run",
      ...(mode.first && mode.persistent ? { persistent: true } : {}),
      ...(mode.first && options.host ? { host: true } : {}),
      code: options.code,
      names: options.tools.map((tool) => tool.name),
      declarations: options.declarations,
      syncTimeoutMs: Math.max(1, Math.trunc(options.timeoutMs)),
    });
  });
}


