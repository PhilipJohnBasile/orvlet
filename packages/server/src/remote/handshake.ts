import type { HelloMessage, HelloAckMessage, HelloAckRuntimeEnv } from "@orvlet/shared";
import { ORVLET_VERSION, formatZodError, helloMessageSchema, sanitizeHelloAckRuntimeEnv } from "@orvlet/shared";
import type { StdioStream } from "./backend.js";

const MAX_HANDSHAKE_DIAGNOSTIC_CHARS = 2048;

export interface HandshakeResult {
  hello: HelloMessage;
  /** Remaining data after the handshake line (to be fed into RPC) */
  remaining: Buffer | null;
}

/**
 * Perform the client-side handshake:
 * 1. Read lines from stdout until we find a orvlet-hello JSON
 *    (skip SSH banner/motd lines)
 * 2. Send a orvlet-hello-ack to stdin
 * 3. Return the hello info and any remaining data
 */
export function performHandshake(
  stream: StdioStream,
  clientId: string,
  timeoutMs = 10_000,
  runtimeEnv?: HelloAckRuntimeEnv,
): Promise<HandshakeResult> {
  const sanitizedRuntimeEnv = sanitizeHelloAckRuntimeEnv(runtimeEnv);
  const hasRuntimeEnv = Object.keys(sanitizedRuntimeEnv).length > 0;
  return new Promise((resolve, reject) => {
    let buffer = "";
    let stdoutText = "";
    let stderrText = "";
    let settled = false;

    const rejectWithDiagnostics = (message: string, exitCode?: number) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(
          formatHandshakeFailure(message, {
            exitCode,
            stdout: stdoutText,
            stderr: stderrText,
          }),
        ),
      );
    };

    const timeout = setTimeout(() => {
      rejectWithDiagnostics("Handshake timeout: no orvlet-hello received within timeout");
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      buffer += text;
      stdoutText = appendLimited(stdoutText, text);

      // Process line by line
      while (true) {
        const newlineIdx = buffer.indexOf("\n");
        if (newlineIdx === -1) break;

        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);

        // Try to parse as hello message
        if (line.startsWith("{")) {
          try {
            const rawValue = JSON.parse(line);
            const result = helloMessageSchema.safeParse(rawValue);
            if (result.success) {
              if (settled) {
                return;
              }
              settled = true;
              cleanup();

              // Send ack
              const ack: HelloAckMessage = {
                type: "orvlet-hello-ack",
                version: ORVLET_VERSION,
                clientId,
                ...(hasRuntimeEnv ? { runtimeEnv: sanitizedRuntimeEnv } : {}),
              };
              stream.stdin.write(JSON.stringify(ack) + "\n");

              resolve({
                hello: result.data as HelloMessage,
                remaining: buffer.length > 0 ? Buffer.from(buffer, "utf-8") : null,
              });
              return;
            }
            if (
              rawValue &&
              typeof rawValue === "object" &&
              "type" in rawValue &&
              (rawValue as { type?: unknown }).type === "orvlet-hello"
            ) {
              rejectWithDiagnostics(`Invalid orvlet-hello: ${formatZodError(result.error)}`);
              return;
            }
          } catch {
            // Not JSON, skip (SSH banner line)
          }
        }
        // Non-JSON lines are treated as SSH banner/motd — skip
      }
    };

    const onStderrData = (chunk: Buffer) => {
      stderrText = appendLimited(stderrText, chunk.toString("utf-8"));
    };

    stream.stdout.on("data", onData);
    stream.stderr.on("data", onStderrData);

    const closeDisposable = stream.onClose((code) => {
      rejectWithDiagnostics("Stream closed before handshake completed", code);
    });

    const cleanup = () => {
      clearTimeout(timeout);
      stream.stdout.removeListener("data", onData);
      stream.stderr.removeListener("data", onStderrData);
      closeDisposable.dispose();
    };
  });
}

function appendLimited(current: string, next: string): string {
  const combined = current + next;
  if (combined.length <= MAX_HANDSHAKE_DIAGNOSTIC_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_HANDSHAKE_DIAGNOSTIC_CHARS);
}

/** The dynamic loader's message when a shared library is missing on the remote host. */
const MISSING_SHARED_LIBRARY = /error while loading shared libraries: ([^\s:]+): cannot open shared object file/u;

/**
 * Names the system library the remote Node.js runtime could not load (specs/ssh-remote-workspaces.md,
 * "Host requirements"), or returns undefined when the failure is something else.
 */
export function describeMissingRemoteLibrary(stderr: string): string | undefined {
  const library = MISSING_SHARED_LIBRARY.exec(stderr)?.[1];
  if (!library) return undefined;
  const example = library.startsWith("libatomic.so")
    ? " (for example the libatomic1 package on Debian or Ubuntu, or libatomic on Fedora)"
    : "";
  return (
    `The selected host is missing ${library}, a system library Orvlet's Node.js runtime needs. ` +
    `Install it on that host${example}; for a Dev Container, add it to the container image. Then connect again.`
  );
}

function formatHandshakeFailure(
  message: string,
  diagnostics: {
    exitCode?: number;
    stdout: string;
    stderr: string;
  },
): string {
  const missingLibrary = describeMissingRemoteLibrary(diagnostics.stderr);
  const parts = [missingLibrary ? `${missingLibrary} ${message}` : message];
  if (diagnostics.exitCode !== undefined) {
    parts.push(`exit code ${diagnostics.exitCode}`);
  }
  const stderr = diagnostics.stderr.trim();
  if (stderr.length > 0) {
    parts.push(`stderr: ${JSON.stringify(stderr)}`);
  }
  const stdout = diagnostics.stdout.trim();
  if (stdout.length > 0) {
    // The Distance server in hello When you leave, the real reason only exists stdout/stderr.
    // If the error only keeps “take the hand closed”, SSH Starting failure host/main In the journal it is printed into no subtitles {}.
    parts.push(`stdout: ${JSON.stringify(stdout)}`);
  }
  return parts.length === 1 ? parts[0]! : `${parts[0]} (${parts.slice(1).join("; ")})`;
}
