import { disposeServiceResourcesAndWait, getAppConfigDir } from "@orvlet/services/node";
import {
  ORVLET_VERSION,
  SERVICE_AUTHORITY_MODE_ENV,
  formatLogPrefix,
  formatZodError,
  helloAckMessageSchema,
} from "@orvlet/shared";
import type { HelloMessage, HelloAckMessage } from "@orvlet/shared";
import { guardProcessOutputStreams } from "@orvlet/shared/stdio-stream-guard";
import { createStdioServer } from "./stdio.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseKeeperKey } from "./keeper/keeperProtocol.js";
import { startKeeperServer } from "./keeper/keeperServer.js";
import { createKeeperConnectionServer } from "./keeper/keeperConnection.js";
import { runKeeperAttach, spawnDetachedKeeper } from "./keeper/keeperAttach.js";
import { hasLiveChildProcess } from "./keeper/keeperWork.js";
import { registerStdioProcessLifecycle } from "./stdio-lifecycle.js";
import { createStdioServices } from "./stdioServices.js";
import {
  materializeBundledOrvletBuiltinProviderConfig,
  readBundledOrvletBuiltinProviderConfig,
} from "./bundledOrvletBuiltinProviderConfig.js";

// A client that goes away closes our pipes; later writes must be dropped, not crash the process.
// Shutdown still follows stdin closing (registerStdioProcessLifecycle).
guardProcessOutputStreams({ stdout: process.stdout, stderr: process.stderr });

// In stdio mode, all logging goes to stderr
const log = (...args: unknown[]) =>
  console.error(formatLogPrefix("orvlet-server:stdio", process.pid), ...args);
const stderrConsoleLog = (...args: unknown[]) => console.error(...args);

// In stdio mode, stdout carries only RPC traffic.
// Previously, service logs at info/debug level went to console.log / console.info,
// Once ordinary text is written to stdout, it directly pollutes the protocol stream and appears as a remote call stuck in pending / loading.
// Here the entry redirects normal console output to stderr, ensuring that all service logs do not corrupt RPC.
console.log = stderrConsoleLog;
console.info = stderrConsoleLog;
console.warn = stderrConsoleLog;
console.debug = stderrConsoleLog;

// --version flag: print version and exit (used by deploy version check)
if (process.argv.includes("--version")) {
  process.stdout.write(ORVLET_VERSION + "\n");
  process.exit(0);
}

function keeperArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : parseKeeperKey(process.argv[index + 1]);
}

function keeperRuntimeRoot(): string {
  return process.env.ORVLET_SERVER_RUNTIME_ROOT?.trim() || join(homedir(), ".orvlet", "server");
}

/**
 * Keeper mode (specs/ssh-remote-workspaces.md): `--keeper-attach <key>` bridges this process's stdio to the
 * keeper, starting it when needed, and ends with the SSH connection while the keeper stays;
 * `--keeper-stop <key>` ends the keeper; `--keeper-serve <key>` is the keeper itself.
 */
async function mainKeeper(): Promise<boolean> {
  const attachKey = keeperArg("--keeper-attach");
  const stopKey = keeperArg("--keeper-stop");
  const serveKey = keeperArg("--keeper-serve");
  if (process.argv.some((arg) => arg.startsWith("--keeper-")) && !attachKey && !stopKey && !serveKey) {
    log("invalid keeper key");
    process.exit(2);
  }
  if (attachKey || stopKey) {
    const code = await runKeeperAttach({
      runtimeRoot: keeperRuntimeRoot(),
      key: (attachKey ?? stopKey)!,
      mode: attachKey ? "attach" : "stop",
      startKeeper: (logFd) => spawnDetachedKeeper(process.argv[1]!, attachKey!, process.env, logFd),
      stdin: process.stdin,
      stdout: process.stdout,
      log,
    });
    process.exit(code);
  }
  if (!serveKey) return false;
  const orvletBuiltinProviderConfigFilePath = await materializeBundledOrvletBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledOrvletBuiltinProviderConfig(),
  });
  const { services } = createStdioServices({ env: process.env, orvletBuiltinProviderConfigFilePath });
  const handle = await startKeeperServer({
    runtimeRoot: keeperRuntimeRoot(),
    key: serveKey,
    version: ORVLET_VERSION,
    log,
    serveConnection: (socket, ack) => createKeeperConnectionServer(services, socket, ack, log),
    shutdown: () => disposeServiceResourcesAndWait(services),
    hasWork: () => hasLiveChildProcess(),
    exit: (code) => process.exit(code),
  });
  if (!handle) process.exit(0);
  return true;
}

async function main() {
  if (await mainKeeper()) return;
  // Phase 1: Send hello message
  const hello: HelloMessage = {
    type: "orvlet-hello",
    version: ORVLET_VERSION,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
  };
  process.stdout.write(JSON.stringify(hello) + "\n");

  // Phase 2: Wait for hello-ack
  const ack = await waitForAck();
  log(`client connected: ${ack.clientId} (v${ack.version})`);

  // Phase 3: Initialize services and start stdio RPC server
  const orvletBuiltinProviderConfigFilePath = await materializeBundledOrvletBuiltinProviderConfig({
    environmentConfigRoot: getAppConfigDir(),
    content: readBundledOrvletBuiltinProviderConfig(),
  });
  const { authorityModeParseResult, services } = createStdioServices({
    env: process.env,
    orvletBuiltinProviderConfigFilePath,
  });
  if (authorityModeParseResult.invalidRawValue) {
    log(
      `${SERVICE_AUTHORITY_MODE_ENV}=${authorityModeParseResult.invalidRawValue} illegal, according to default Environment Authority mode starts`,
    );
  }
  const stdioServer = createStdioServer(services);
  registerStdioProcessLifecycle({
    stdin: process.stdin,
    signalSource: process,
    log,
    stopRpc: () => stdioServer.stop(),
    // Desktop Host We will wait disposeServiceResourcesAndWait, The Distance stdio
    // entry Still directly process.exit, This leads to their hosting workspace Agent It is not until the process of cleaning of the tree is completed.
    // The Distance server Also ServiceCollection owner, Before the withdrawal, the same excess recycling agreement must be followed.
    dispose: () => disposeServiceResourcesAndWait(services),
    exit: (code) => process.exit(code),
  });
  // ready The log must be withdrawn from the surveillance registration; otherwise SSH exactly in ready After the break,
  // SIGHUP/SIGTERM It may fall Node Processing and circumventing Agent cleanup.
  log("stdio mode ready");
}

function waitForAck(): Promise<HelloAckMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Handshake timeout: no hello-ack received within 10s"));
    }, 10_000);

    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        // Remove listener — remaining data in buffer will be consumed by RPC
        process.stdin.removeListener("data", onData);
        clearTimeout(timeout);

        try {
          const rawValue = JSON.parse(line);
          const result = helloAckMessageSchema.safeParse(rawValue);
          if (!result.success) {
            reject(new Error(`Invalid hello-ack: ${formatZodError(result.error)}`));
            return;
          }
          const msg = result.data as HelloAckMessage;
          // If there's remaining data after the newline, push it back
          const remaining = buffer.slice(newlineIdx + 1);
          if (remaining.length > 0) {
            process.stdin.unshift(Buffer.from(remaining, "utf-8"));
          }
          resolve(msg);
        } catch (err) {
          reject(new Error(`Failed to parse hello-ack: ${err}`));
        }
      }
    };

    process.stdin.on("data", onData);
  });
}

main().catch((err) => {
  log("fatal:", err);
  process.exit(1);
});
