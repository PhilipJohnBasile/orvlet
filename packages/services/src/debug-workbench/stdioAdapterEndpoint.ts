// A stdio debug adapter process (debugpy, lldb-dap) as a DAP endpoint. Content-Length framing is
// the same as LSP's, so the bounded reader of the language servers is reused.
import { encodeLspMessage, LspMessageReader } from "@orvlet/shared/language-servers-node";
import type { DapEndpoint, DapMessage } from "./dapClient.js";
import { spawnGroupProcess, TextRing } from "./processGroup.js";

const STDERR_TAIL = 4 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function startStdioAdapter(input: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }): DapEndpoint {
  const processHandle = spawnGroupProcess(input.command, input.args, { cwd: input.cwd, env: input.env });
  const messageListeners = new Set<(message: DapMessage) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  const stderr = new TextRing(STDERR_TAIL);
  let closedReason: string | null = null;
  const close = (reason: string) => {
    if (closedReason !== null) return;
    closedReason = reason;
    for (const listener of closeListeners) listener(reason);
    closeListeners.clear();
  };
  const reader = new LspMessageReader(
    (message) => {
      if (!isRecord(message)) return;
      for (const listener of messageListeners) listener(message);
    },
    (error) => {
      close(`The debug adapter sent an invalid message: ${error.message}`);
      void processHandle.terminate();
    },
  );
  processHandle.child.stdout?.on("data", (chunk: Buffer) => reader.push(chunk));
  processHandle.child.stderr?.on("data", (chunk: Buffer) => stderr.append(chunk.toString("utf8")));
  void processHandle.exited.then(({ code, signal }) => {
    const tail = stderr.toString().trim();
    const status = signal ? `was ended by ${signal}` : `exited with code ${code ?? "unknown"}`;
    close(`The debug adapter ${status}${tail ? `: ${tail}` : "."}`);
  });
  return {
    send(message) {
      if (closedReason !== null) return;
      const stdin = processHandle.child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      stdin.write(encodeLspMessage(message));
    },
    onMessage(listener) {
      messageListeners.add(listener);
    },
    onClose(listener) {
      if (closedReason !== null) listener(closedReason);
      else closeListeners.add(listener);
    },
    async dispose() {
      await processHandle.terminate();
      close("The debug session ended.");
    },
  };
}
