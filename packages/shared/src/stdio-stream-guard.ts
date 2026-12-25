/**
 * Keeps a process alive when the reading end of its stdout or stderr pipe goes away.
 *
 * A child process (the window's Local Host, the self-hosted server) whose parent closed the pipe gets
 * an asynchronous `EPIPE` (or `ERR_STREAM_DESTROYED` on a later write) as an 'error' event. Without a
 * listener that event becomes an uncaught exception and kills the process. The guard turns the closed
 * stream into a no-op sink; any other stream error is reported on the other stream while it is usable.
 * No Node-only imports, so the module stays safe to bundle anywhere.
 */

type WriteCallback = (error?: Error | null) => void;

export interface GuardableOutputStream {
  on(event: "error", listener: (error: Error) => void): unknown;
  write(chunk: unknown, encodingOrCallback?: unknown, callback?: WriteCallback): boolean;
}

export type GuardedStreamName = "stdout" | "stderr";

export interface ProcessOutputStreamGuard {
  isClosed(name: GuardedStreamName): boolean;
}

const CLOSED_OUTPUT_STREAM_ERROR_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED"]);

export function isClosedOutputStreamError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const { code } = error as { code?: unknown };
  return typeof code === "string" && CLOSED_OUTPUT_STREAM_ERROR_CODES.has(code);
}

function dropWrite(
  _chunk: unknown,
  encodingOrCallback?: unknown,
  callback?: WriteCallback,
): boolean {
  const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
  if (typeof done === "function") {
    queueMicrotask(() => (done as WriteCallback)(null));
  }
  return true;
}

function describeError(error: Error): string {
  const code = (error as { code?: unknown }).code;
  return `${error.name}: ${error.message}${typeof code === "string" ? ` (${code})` : ""}`;
}

/** Installs 'error' listeners on both streams. Call once, as early as possible in the entry. */
export function guardProcessOutputStreams(streams: {
  stdout: GuardableOutputStream;
  stderr: GuardableOutputStream;
}): ProcessOutputStreamGuard {
  const closed: Record<GuardedStreamName, boolean> = { stdout: false, stderr: false };

  const install = (name: GuardedStreamName, other: GuardedStreamName): void => {
    const stream = streams[name];
    stream.on("error", (error) => {
      if (isClosedOutputStreamError(error)) {
        if (!closed[name]) {
          closed[name] = true;
          // Everything written from now on (console, loggers, raw writes) is dropped.
          stream.write = dropWrite;
        }
        return;
      }
      if (closed[other]) {
        return;
      }
      try {
        streams[other].write(`[stdio] ${name} stream error: ${describeError(error)}\n`);
      } catch {
        // The other stream failed as well; there is nowhere left to report to.
      }
    });
  };

  install("stdout", "stderr");
  install("stderr", "stdout");
  return { isClosed: (name) => closed[name] };
}
