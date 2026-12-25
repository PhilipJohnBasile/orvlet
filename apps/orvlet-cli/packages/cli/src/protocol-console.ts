import { Console } from "node:console";

/**
 * Exit boundary for the console installed to isolate CLI stdout (stdio protocol / TUI).
 *
 * app-server/agent-server stdout only carries Orvlet Protocol NDJSON, but third-party
 * SDKs may write plain text via console.*. If output is not separated before loading these dependencies,
 * any log would be parsed as JSON by the Host or directly overwrite the current TUI frame.
 */
export function installStderrConsoleBoundary(stderr: NodeJS.WritableStream): () => void {
  const originalConsole = globalThis.console;
  globalThis.console = new Console({ stdout: stderr, stderr });

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    globalThis.console = originalConsole;
  };
}
