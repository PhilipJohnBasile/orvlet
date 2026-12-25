/**
 * Launches one sandboxed VS Code extension run on the Local Host (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Running a command"). One process per run:
 * `/usr/bin/sandbox-exec -p <deny-by-default profile> <Orvlet's Node runtime> --permission … shim`,
 * in its own process group with a minimal environment, talking JSON-RPC over stdio. Every message
 * from the sandbox is validated; the process group is always killed when the run ends.
 */
import { spawn } from "node:child_process";
import { access, constants, realpath } from "node:fs/promises";
import { dirname, sep } from "node:path";
import {
  FOREIGN_EXTENSION_ACTIVATION_TIMEOUT_MS,
  FOREIGN_EXTENSION_COMMAND_TIMEOUT_MS,
  FOREIGN_EXTENSION_MAX_NOTIFICATIONS,
  FOREIGN_EXTENSION_MAX_STDOUT_BYTES,
  FOREIGN_RPC_METHODS,
  SANDBOX_EXEC_PATH,
  buildForeignExtensionSeatbeltProfile,
  foreignExtensionNodeFlags,
  foreignRpcRequest,
  parseForeignExecuteResult,
  parseForeignInitializeResult,
  parseForeignSandboxLine,
  seatbeltCommandPrefix,
  type ForeignExecuteParams,
  type ForeignExecuteResult,
} from "@orvlet/shared/foreign-extension-sandbox";

export interface ForeignSandboxRuntime {
  /** Real path of the binary sandbox-exec runs. */
  executable: string;
  /** Extra environment the runtime needs (ELECTRON_RUN_AS_NODE for Electron). */
  env: Record<string, string>;
  /** Real paths the runtime must read to start. */
  readRoots: string[];
}

/**
 * Orvlet's own Node runtime for a sandboxed run: Electron run as Node (reading its app bundle),
 * or, outside Electron (tests, the CLI), the Node binary running this process.
 */
export async function resolveForeignSandboxRuntime(execPath = process.execPath, isElectron = Boolean(process.versions.electron)): Promise<ForeignSandboxRuntime> {
  const executable = await realpath(execPath);
  const parts = executable.split(sep);
  const appIndex = parts.findIndex((part) => part.endsWith(".app"));
  const readRoots = appIndex > 0 ? [parts.slice(0, appIndex + 1).join(sep)] : [dirname(executable)];
  return { executable, env: isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}, readRoots };
}

export async function sandboxExecExists(): Promise<boolean> {
  try {
    await access(SANDBOX_EXEC_PATH, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface ForeignSandboxRunInput {
  runtime: ForeignSandboxRuntime;
  /** The shim program file (already written and verified by the caller). */
  hostScriptPath: string;
  packageDir: string;
  storageDir: string;
  grantedReadPaths?: string[];
  extensionId: string;
  main: string;
  configuration: Record<string, unknown>;
  execute: ForeignExecuteParams;
  /** Test seam: false drops Node's permission flags so only Seatbelt stands. Default true. */
  nodePermissionLayer?: boolean;
  activationTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export interface ForeignSandboxRunOutcome {
  activated: boolean;
  registeredCommands: string[];
  execute?: ForeignExecuteResult;
  /** Why the run did not finish (activation failure, timeout, crash, protocol error). */
  error?: string;
  messages: { level: "info" | "warning" | "error"; text: string }[];
  output: { channel: string; text: string }[];
  statusBar: { id: number; text: string; tooltip?: string; visible: boolean }[];
  unsupported: { name: string; detail: string }[];
  console: { level: string; text: string }[];
  invalidLines: number;
  exit: { code: number | null; signal: string | null };
  /** The Seatbelt profile and argv used, for the run report. */
  sandbox: { profile: string; nodeFlags: string[] };
}

const killGroup = (pid: number | undefined) => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
};

/** Runs one command of one installed extension in a fresh sandboxed process. */
export async function runInForeignExtensionSandbox(input: ForeignSandboxRunInput): Promise<ForeignSandboxRunOutcome> {
  const real = async (path: string) => realpath(path);
  const paths = {
    runtimeExecutable: input.runtime.executable,
    runtimeReadRoots: input.runtime.readRoots,
    hostDir: dirname(await real(input.hostScriptPath)),
    packageDir: await real(input.packageDir),
    storageDir: await real(input.storageDir),
    grantedReadPaths: await Promise.all((input.grantedReadPaths ?? []).map(real)),
  };
  const hostScript = await real(input.hostScriptPath);
  const profile = buildForeignExtensionSeatbeltProfile(paths);
  const nodeFlags = input.nodePermissionLayer === false ? [] : foreignExtensionNodeFlags(paths);
  const outcome: ForeignSandboxRunOutcome = {
    activated: false,
    registeredCommands: [],
    messages: [],
    output: [],
    statusBar: [],
    unsupported: [],
    console: [],
    invalidLines: 0,
    exit: { code: null, signal: null },
    sandbox: { profile: profile.profile, nodeFlags },
  };

  const child = spawn(SANDBOX_EXEC_PATH, [...seatbeltCommandPrefix(profile), paths.runtimeExecutable, ...nodeFlags, hostScript], {
    cwd: paths.storageDir,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...input.runtime.env,
      HOME: paths.storageDir,
      TMPDIR: paths.storageDir,
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      NODE_OPTIONS: "",
    },
  });

  const waiters = new Map<number, (message: { result?: unknown; error?: { message: string } }) => void>();
  let stdoutBytes = 0;
  let notifications = 0;
  let buffer = "";
  let stderr = "";
  let ended: string | undefined;
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", (code, signal) => {
      outcome.exit = { code, signal };
      resolveExit();
    });
    child.once("error", (error) => {
      ended ??= `The sandbox could not start: ${error.message}`;
      resolveExit();
    });
  });
  const failAll = (reason: string) => {
    ended ??= reason;
    for (const resolveWaiter of waiters.values()) resolveWaiter({ error: { message: reason } });
    waiters.clear();
  };
  void exited.then(() => failAll(stderr.trim() ? `The sandboxed process ended: ${stderr.trim().slice(0, 500)}` : "The sandboxed process ended."));

  const handleLine = (line: string) => {
    if (!line.trim()) return;
    const message = parseForeignSandboxLine(line);
    if (message.kind === "invalid") {
      outcome.invalidLines += 1;
      return;
    }
    if (message.kind === "response") {
      const resolveWaiter = waiters.get(message.id);
      if (!resolveWaiter) return; // Late or forged ids are ignored.
      waiters.delete(message.id);
      resolveWaiter(message);
      return;
    }
    notifications += 1;
    if (notifications > FOREIGN_EXTENSION_MAX_NOTIFICATIONS) return;
    const { notification } = message;
    switch (notification.method) {
      case "window/showMessage":
        outcome.messages.push(notification.params);
        break;
      case "output/append":
        outcome.output.push(notification.params);
        break;
      case "statusBar/update":
        outcome.statusBar.push(notification.params);
        break;
      case "api/unsupported":
        outcome.unsupported.push(notification.params);
        break;
      case "console/log":
        outcome.console.push(notification.params);
        break;
    }
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBytes += Buffer.byteLength(chunk);
    if (stdoutBytes > FOREIGN_EXTENSION_MAX_STDOUT_BYTES) {
      failAll("The extension wrote more output than a run allows; it was stopped.");
      killGroup(child.pid);
      return;
    }
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 8192) stderr += chunk;
  });
  child.stdin.on("error", () => {});

  let nextId = 1;
  const request = (method: string, params: unknown, timeoutMs: number, label: string) =>
    new Promise<{ result?: unknown; error?: { message: string } }>((resolveRequest) => {
      if (ended) {
        resolveRequest({ error: { message: ended } });
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolveRequest({ error: { message: `${label} did not finish within ${Math.round(timeoutMs / 1000)} s; the run was stopped.` } });
      }, timeoutMs);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolveRequest(message);
      });
      child.stdin.write(foreignRpcRequest(id, method, params));
    });

  try {
    const initialized = await request(
      FOREIGN_RPC_METHODS.initialize,
      {
        extensionId: input.extensionId,
        packageDir: paths.packageDir,
        main: input.main,
        storageDir: paths.storageDir,
        configuration: input.configuration,
      },
      input.activationTimeoutMs ?? FOREIGN_EXTENSION_ACTIVATION_TIMEOUT_MS,
      "Activation",
    );
    if (initialized.error) {
      outcome.error = `The extension did not activate: ${initialized.error.message}`;
      return outcome;
    }
    try {
      outcome.registeredCommands = parseForeignInitializeResult(initialized.result).commands;
    } catch {
      outcome.error = "The sandbox answered activation with an invalid result.";
      return outcome;
    }
    outcome.activated = true;
    const executed = await request(
      FOREIGN_RPC_METHODS.executeCommand,
      input.execute,
      input.commandTimeoutMs ?? FOREIGN_EXTENSION_COMMAND_TIMEOUT_MS,
      "The command",
    );
    if (executed.error) {
      outcome.error = executed.error.message;
      return outcome;
    }
    try {
      outcome.execute = parseForeignExecuteResult(executed.result);
    } catch {
      outcome.error = "The sandbox answered the command with an invalid result.";
    }
    return outcome;
  } finally {
    child.stdin.end();
    killGroup(child.pid);
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 2000))]);
  }
}
