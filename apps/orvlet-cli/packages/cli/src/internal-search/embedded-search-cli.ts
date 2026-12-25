import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type EmbeddedSearchCommand = "find" | "grep";

type EmbeddedSearchWritable = {
  destroyed?: boolean;
  off?(event: "error", listener: (error: NodeJS.ErrnoException) => void): void;
  on?(event: "error", listener: (error: NodeJS.ErrnoException) => void): void;
  write(chunk: string | Uint8Array): boolean | void;
};

const GREP_DEFAULT_ARGS = [
  "-G",
  "-I",
  "--exclude-dir=.git",
  "--exclude-dir=.svn",
  "--exclude-dir=.hg",
  "--exclude-dir=.bzr",
  "--exclude-dir=.jj",
  "--exclude-dir=.sl",
] as const;

const GREP_BYPASS_PATTERNS = [
  /^-.*-filter.*$/u,
  /^-.*-pager.*$/u,
  /^-.*-view.*$/u,
  /^-.*-format-open.*$/u,
  /^-.*-config.*$/u,
  /^---.*$/u,
  /^-@.*$/u,
  /^-.*-save-config.*$/u,
  // ugrep of -z/-Z and GNU grep of null-data Difference in terms; these parameters must turn back to the system grep.
  /^-[Zz].*$/u,
  /^-[^-].*[Zz].*$/u,
  /^--null$/u,
  /^--null-data$/u,
] as const;

const OUTPUT_CLOSED_ERROR_CODES = new Set(["EPIPE", "EIO", "ENXIO", "EBADF"]);
const SIGTERM_TO_SIGKILL_MS = 750;
const DEFAULT_ABORT_EXIT_CODE = 130;
const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};
const EMBEDDED_SEARCH_ABORT_REASON = "embedded-search-abort";

interface EmbeddedSearchAbortReason {
  exitCode: number;
  kind: typeof EMBEDDED_SEARCH_ABORT_REASON;
  signal?: NodeJS.Signals;
}

interface EmbeddedSearchIo {
  cwd: string;
  signal?: AbortSignal;
  stderr: EmbeddedSearchWritable;
  stdin?: NodeJS.ReadableStream;
  stdout: EmbeddedSearchWritable;
}

export async function runEmbeddedSearchCli(
  argv: readonly string[],
  io: EmbeddedSearchIo,
): Promise<number> {
  const command = argv[0];
  if (command !== "find" && command !== "grep") {
    io.stderr.write(`unsupported embedded search command: ${command ?? ""}\n`);
    return 2;
  }

  const abortScope = createEmbeddedSearchAbortScope(io.signal);
  try {
    return await runNativeSearchCommand(command, argv.slice(1), io, abortScope.signal);
  } finally {
    abortScope.dispose();
  }
}

function resolveNativeSearchArgs(
  command: EmbeddedSearchCommand,
  args: readonly string[],
): string[] {
  if (command !== "grep") return [...args];
  if (args.some(isGrepBypassArgument)) return [...args];
  return [...GREP_DEFAULT_ARGS, ...args];
}

function runNativeSearchCommand(
  command: EmbeddedSearchCommand,
  args: readonly string[],
  io: EmbeddedSearchIo,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(exitCodeForAbortSignal(signal));
      return;
    }

    const child = spawn(command, resolveNativeSearchArgs(command, args), {
      cwd: io.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let childExited = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let terminationRequested = false;
    let stdoutClosed = false;
    let stderrClosed = false;

    const cleanupRuntimeListeners = () => {
      io.stdout.off?.("error", onStdoutError);
      io.stderr.off?.("error", onStderrError);
      signal.removeEventListener("abort", onAbort);
    };

    const settle = (exitCode: number) => {
      if (settled) return;
      settled = true;
      cleanupRuntimeListeners();
      resolve(exitCode);
    };

    const requestChildTermination = () => {
      if (terminationRequested || childExited) return;
      terminationRequested = true;
      forceKillTimer = terminateNativeSearchChild(child, () => childExited);
    };

    const onAbort = () => {
      // embedded search The real search process __internal-search again spawn;
      // You can’t depend on the external Bash The process of cleaning the tree, otherwise remote/When storage search is cancelled native find/grep Possibly remaining.
      requestChildTermination();
    };

    // internal grep It is often placed in the model `grep ... | head` In the pipe; the downstream will be closed after enough reading stdout.
    // originally grep/ugrep He will be quietly dealing with this SIGPIPE, Node The transmission layer must also be absorbed EPIPE And stop the subprocesses, avoiding the result of the stack pollution tool.
    const stopAfterStdoutClosed = () => {
      stdoutClosed = true;
      requestChildTermination();
      settle(0);
    };

    const onStdoutError = (error: NodeJS.ErrnoException) => {
      if (isOutputClosedError(error)) {
        stopAfterStdoutClosed();
      }
    };
    const onStderrError = (error: NodeJS.ErrnoException) => {
      if (isOutputClosedError(error)) {
        stderrClosed = true;
      }
    };

    io.stdout.on?.("error", onStdoutError);
    io.stderr.on?.("error", onStderrError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }

    child.stdout.on("data", (chunk: Uint8Array) => {
      if (stdoutClosed || io.stdout.destroyed) return;
      try {
        io.stdout.write(chunk);
      } catch (error) {
        if (isOutputClosedError(error)) {
          stopAfterStdoutClosed();
          return;
        }
        throw error;
      }
    });
    child.stderr.on("data", (chunk: Uint8Array) => {
      if (stderrClosed || io.stderr.destroyed) return;
      try {
        io.stderr.write(chunk);
      } catch (error) {
        if (isOutputClosedError(error)) {
          stderrClosed = true;
          return;
        }
        throw error;
      }
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      if (!stderrClosed && !io.stderr.destroyed) {
        try {
          io.stderr.write(`failed to run embedded ${command}: ${error.message}\n`);
        } catch (writeError) {
          if (!isOutputClosedError(writeError)) {
            throw writeError;
          }
        }
      }
      settle(signal.aborted ? exitCodeForAbortSignal(signal) : error.code === "ENOENT" ? 127 : 1);
    });
    child.on("close", (code, childSignal) => {
      childExited = true;
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      settle(signal.aborted ? exitCodeForAbortSignal(signal) : (code ?? (childSignal ? 128 : 1)));
    });

    if (io.stdin) {
      io.stdin.pipe(child.stdin);
      child.stdin.on("error", () => {
        // Native grep/find may exit before consuming stdin, which is normal for file-only commands.
      });
    } else {
      child.stdin.end();
    }
  });
}

function createEmbeddedSearchAbortScope(parentSignal?: AbortSignal): {
  dispose: () => void;
  signal: AbortSignal;
} {
  const controller = new AbortController();
  const processListeners: Array<[NodeJS.Signals, () => void]> = [];
  let disposed = false;

  const abortFromParent = () => {
    if (controller.signal.aborted) return;
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  }

  if (!controller.signal.aborted) {
    for (const signal of embeddedSearchShutdownSignals()) {
      const listener = () => {
        if (!controller.signal.aborted) {
          controller.abort(createSignalAbortReason(signal));
        }
      };
      process.once(signal, listener);
      processListeners.push([signal, listener]);
    }
  }

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      parentSignal?.removeEventListener("abort", abortFromParent);
      for (const [signal, listener] of processListeners) {
        process.off(signal, listener);
      }
    },
    signal: controller.signal,
  };
}

function terminateNativeSearchChild(
  child: ChildProcessWithoutNullStreams,
  hasExited: () => boolean,
): NodeJS.Timeout | undefined {
  const pid = child.pid;
  if (!pid) {
    child.kill("SIGTERM");
    return undefined;
  }

  // native find/grep is __internal-search the direct subprocess;
  // Keep it on the outside Bash In the process group, the Bash runner The two parts of the cleaning can still be kept, at the same time wrapper End yourself directly child.
  child.kill("SIGTERM");

  const timer = setTimeout(() => {
    if (hasExited()) return;
    child.kill("SIGKILL");
  }, SIGTERM_TO_SIGKILL_MS);
  timer.unref();
  return timer;
}

function createSignalAbortReason(signal: NodeJS.Signals): EmbeddedSearchAbortReason {
  return {
    exitCode: SIGNAL_EXIT_CODES[signal] ?? DEFAULT_ABORT_EXIT_CODE,
    kind: EMBEDDED_SEARCH_ABORT_REASON,
    signal,
  };
}

function exitCodeForAbortSignal(signal: AbortSignal): number {
  return isEmbeddedSearchAbortReason(signal.reason)
    ? signal.reason.exitCode
    : DEFAULT_ABORT_EXIT_CODE;
}

function isEmbeddedSearchAbortReason(reason: unknown): reason is EmbeddedSearchAbortReason {
  return (
    typeof reason === "object" &&
    reason !== null &&
    "kind" in reason &&
    reason.kind === EMBEDDED_SEARCH_ABORT_REASON &&
    "exitCode" in reason &&
    typeof reason.exitCode === "number"
  );
}

function embeddedSearchShutdownSignals(): NodeJS.Signals[] {
  return ["SIGINT", "SIGTERM", "SIGHUP"];
}

function isGrepBypassArgument(argument: string): boolean {
  return GREP_BYPASS_PATTERNS.some((pattern) => pattern.test(argument));
}

function isOutputClosedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    OUTPUT_CLOSED_ERROR_CODES.has(error.code)
  );
}
