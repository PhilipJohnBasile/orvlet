/**
 * Process entry of the terminal host (specs/persistent-terminals.md). The desktop bundles it as
 * `out/host/terminalHost.js`; tests run this file directly. Configuration comes only from the
 * environment the Local Host sets when it starts the host.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { TERMINAL_HOST_ARGV_MARKER, TERMINAL_HOST_ENV } from "./terminalHostProtocol.js";

export { resolveTerminalHostDir } from "./terminalHostProtocol.js";
import { runTerminalHostServer } from "./terminalHostServer.js";

type NodePtyModule = typeof import("node-pty");

function readPositiveInt(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

async function loadPty(): Promise<NodePtyModule> {
  const explicit = process.env.ORVLET_NODE_PTY_PATH?.trim();
  if (explicit) {
    const require = createRequire(join(explicit, "package.json"));
    return require(explicit) as NodePtyModule;
  }
  return (await import("node-pty")) as NodePtyModule;
}

export async function startTerminalHostFromEnv(): Promise<void> {
  const dir = process.env[TERMINAL_HOST_ENV.dir]?.trim();
  if (!dir) {
    process.stderr.write("ORVLET_TERMINAL_HOST_DIR is not set\n");
    process.exit(2);
  }
  // The host is detached and has no terminal; an EPIPE on a closed stdio must not end it.
  process.stdout.on("error", () => undefined);
  process.stderr.on("error", () => undefined);
  try {
    await runTerminalHostServer({
      dir,
      idleMs: readPositiveInt(TERMINAL_HOST_ENV.idleMs),
      emptyExitMs: readPositiveInt(TERMINAL_HOST_ENV.emptyExitMs),
      maxSessions: readPositiveInt(TERMINAL_HOST_ENV.maxSessions),
      maxAgentSessions: readPositiveInt(TERMINAL_HOST_ENV.maxAgentSessions),
      loadPty,
    });
  } catch (error) {
    process.stderr.write(`terminal host failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

export { TERMINAL_HOST_ARGV_MARKER };

// Started as the host process (desktop bundle entry or tests): run at once. Importing the module
// anywhere else does nothing.
if (process.argv.includes(TERMINAL_HOST_ARGV_MARKER) && process.env[TERMINAL_HOST_ENV.dir]) {
  void startTerminalHostFromEnv();
}
