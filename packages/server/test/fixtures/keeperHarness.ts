// Test harness: a keeper process with fake services (an echo server) and the real attach bridge.
// Run as `tsx keeperHarness.ts --keeper-serve <key>` or `--keeper-attach <key>` / `--keeper-stop <key>`.
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { startKeeperServer } from "../../src/keeper/keeperServer.js";
import { runKeeperAttach, spawnDetachedKeeper } from "../../src/keeper/keeperAttach.js";
import { hasLiveChildProcess } from "../../src/keeper/keeperWork.js";
import { parseKeeperKey } from "../../src/keeper/keeperProtocol.js";

void createServer;
const [flag, rawKey] = process.argv.slice(2);
const key = parseKeeperKey(rawKey);
const runtimeRoot = process.env.ORVLET_SERVER_RUNTIME_ROOT!;
const log = (...args: unknown[]) => console.error("[harness]", ...args);
if (!key || !flag) {
  console.error("usage");
  process.exit(2);
}

if (flag === "--keeper-serve") {
  let children: ReturnType<typeof spawn> | undefined;
  const handle = await startKeeperServer({
    runtimeRoot,
    key,
    version: "test",
    log,
    idleExitMs: Number(process.env.TEST_IDLE_MS ?? 15 * 60_000),
    maxDetachedMs: Number(process.env.TEST_MAX_MS ?? 12 * 3_600_000),
    probeIntervalMs: Number(process.env.TEST_PROBE_MS ?? 30_000),
    // After the handshake the connection speaks a line echo: "work" starts a child process (sleep),
    // anything else is echoed back.
    serveConnection: (socket) => {
      socket.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (text.startsWith("work")) {
          children = spawn("sleep", ["30"], { stdio: "ignore" });
          children.unref();
          socket.write("started\n");
        } else if (text.startsWith("pid")) {
          socket.write(`${process.pid}\n`);
        } else {
          socket.write(`echo:${text}`);
        }
      });
      return { stop: async () => undefined };
    },
    shutdown: async () => {
      children?.kill();
    },
    hasWork: () => hasLiveChildProcess(),
    exit: (code) => process.exit(code),
  });
  if (!handle) process.exit(0);
} else {
  const code = await runKeeperAttach({
    runtimeRoot,
    key,
    mode: flag === "--keeper-stop" ? "stop" : "attach",
    startKeeper: (logFd) => spawnDetachedKeeper(process.argv[1]!, key, process.env, logFd),
    stdin: process.stdin,
    stdout: process.stdout,
    log,
  });
  process.exit(code);
}
