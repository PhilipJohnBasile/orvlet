// `orvlet runner list|add|remove|check|handoff|attach` (specs/headless-server.md, "Runners"). This
// command is the only writer of runners.json; runner sessions are recorded with their remote
// workspace identity, never a local path.
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { runnerAcpCommand, runOnRunner } from "./acp-launch.js";
import { AcpSessionClient, type AcpSessionSink } from "./acp-session.js";
import { readRunners, requireRunner, runnerSchema, runnersFilePath, type RunnerConfig } from "./config-files.js";
import { withFileLock, writeJsonFileAtomic } from "./file-io.js";
import {
  copyWorkspaceToRunner,
  findRunnerSession,
  handoffPrompt,
  readLocalTranscript,
  recordRunnerSession,
  runnerWorkspaceIdentity,
} from "./runner-handoff.js";
import { askOnTerminal, denyAnswer } from "./terminal-approvals.js";
import { moveTaskBack, moveTaskToRunner } from "./runner-move.js";

export interface RunnerCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
}

export const RUNNER_USAGE = `Usage: orvlet runner list
       orvlet runner add <name> --host <host> --user <user> [--port <n>] [--identity-file <path>]
                         [--known-hosts-file <path>] [--orvlet-command <command>] [--workspace-root <dir>]
       orvlet runner remove <name>
       orvlet runner check <name>
       orvlet runner handoff <name> --session <id> [--cwd <local dir>] [--include-secret-files] [--approvals deny|ask]
       orvlet runner attach <name> <remote session id> [--prompt <text>] [--approvals deny|ask]
       orvlet runner move <name> --session <id> [--cwd <local dir>] [--prompt <next step>] [--include-secret-files] [--approvals deny|ask]
       orvlet runner move-back <name> <remote session id> [--cwd <local repository>] [--prompt <next step>] [--include-secret-files] [--approvals deny|ask]

A runner is an SSH host with Orvlet installed. It uses its own models and credentials; nothing local
is sent to it except the files a handoff copies. The host key must already be known.
`;

const FLAG_KEYS: Record<string, keyof RunnerConfig> = {
  "--host": "host",
  "--user": "user",
  "--port": "port",
  "--identity-file": "identityFile",
  "--known-hosts-file": "knownHostsFile",
  "--orvlet-command": "orvletCommand",
  "--workspace-root": "workspaceRoot",
};

function readFlags(argv: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (!flag.startsWith("--") || value === undefined) throw new Error(`Unexpected argument: ${flag}`);
    flags[flag] = value;
    index += 1;
  }
  return flags;
}

function streamingSink(context: RunnerCommandContext, approvals: string): AcpSessionSink {
  return {
    update: (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const text = (update.content as { text?: string } | undefined)?.text;
        if (text) context.stdout.write(text);
      } else if (update.sessionUpdate === "tool_call") {
        context.stderr.write(`[tool] ${String(update.title ?? update.toolCallId)}\n`);
      }
    },
    permission: async (request, signal) =>
      approvals === "ask" && (context.stdin as NodeJS.ReadStream).isTTY
        ? askOnTerminal(request, { input: context.stdin, output: context.stderr }, signal)
        : denyAnswer(request),
  };
}

async function add(context: RunnerCommandContext, name: string, rest: readonly string[]): Promise<number> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name)) throw new Error("A runner name uses letters, digits, '.', '_' or '-'.");
  const flags = readFlags(rest);
  const draft: Record<string, unknown> = {};
  for (const [flag, value] of Object.entries(flags)) {
    const key = FLAG_KEYS[flag];
    if (!key) throw new Error(`Unknown option: ${flag}`);
    draft[key] = key === "port" ? Number(value) : value;
  }
  const checked = runnerSchema.safeParse(draft);
  if (!checked.success) throw new Error(`${checked.error.issues[0]?.path.join(".")} ${checked.error.issues[0]?.message}`);
  const filePath = runnersFilePath(context.env);
  await withFileLock(filePath, async () => {
    const file = await readRunners(context.env);
    file.runners[name] = checked.data;
    await writeJsonFileAtomic(filePath, file);
  });
  context.stdout.write(`Saved runner ${name} (${checked.data.user}@${checked.data.host}:${checked.data.port}).\n`);
  return 0;
}

async function handoff(context: RunnerCommandContext, name: string, rest: readonly string[]): Promise<number> {
  const includeSecretFiles = rest.includes("--include-secret-files");
  const flags = readFlags(rest.filter((arg) => arg !== "--include-secret-files"));
  const sessionId = flags["--session"];
  if (!sessionId) throw new Error("handoff needs --session <id>.");
  const runner = await requireRunner(context.env, name);
  const localCwd = await realpath(resolve(context.cwd(), flags["--cwd"] ?? "."));
  context.stderr.write(`Reading session ${sessionId}…\n`);
  const transcript = await readLocalTranscript(context.env, localCwd, sessionId, context.version);
  context.stderr.write(`Copying ${localCwd} to ${name}…\n`);
  const { remoteCwd, selection } = await copyWorkspaceToRunner(runner, context.env, localCwd, `${basename(localCwd)}-${sessionId.slice(0, 8)}`, {
    includeSecrets: includeSecretFiles,
  });
  context.stderr.write(`Copied ${selection.files.length} files.\n`);
  if (selection.skippedSecrets.length > 0)
    context.stderr.write(`Left out files that may contain secrets (pass --include-secret-files to copy them): ${selection.skippedSecrets.join(", ")}\n`);
  if (selection.skippedFolders.length > 0)
    context.stderr.write(`Left out nested repositories: ${selection.skippedFolders.join(", ")}\n`);
  const client = await AcpSessionClient.open(
    runnerAcpCommand(runner, context.env, undefined),
    { cwd: remoteCwd, clientName: "orvlet runner handoff", version: context.version },
    streamingSink(context, flags["--approvals"] ?? "deny"),
  );
  const workspaceIdentity = runnerWorkspaceIdentity(runner, remoteCwd);
  await recordRunnerSession(context.env, {
    runner: name,
    remoteSessionId: client.sessionId,
    remoteCwd,
    workspaceIdentity,
    fromSessionId: sessionId,
    createdAt: new Date().toISOString(),
  });
  context.stderr.write(`Runner session ${client.sessionId} in ${workspaceIdentity}\n`);
  try {
    const stopReason = await client.prompt(handoffPrompt(transcript, localCwd));
    context.stdout.write("\n");
    return stopReason === "end_turn" ? 0 : 1;
  } finally {
    await client.close();
  }
}

async function attach(context: RunnerCommandContext, name: string, rest: readonly string[]): Promise<number> {
  const [remoteSessionId, ...flagArgs] = rest;
  if (!remoteSessionId) throw new Error("attach needs a remote session id.");
  const flags = readFlags(flagArgs);
  const runner = await requireRunner(context.env, name);
  const record = await findRunnerSession(context.env, name, remoteSessionId, runner);
  if (!record) throw new Error(`No recorded session ${remoteSessionId} on runner ${name}.`);
  if (record.workspaceIdentity.trim() !== runnerWorkspaceIdentity(runner, record.remoteCwd))
    throw new Error(`Runner ${name} now points at another host; the session belongs to ${record.workspaceIdentity}.`);
  const client = await AcpSessionClient.open(
    runnerAcpCommand(runner, context.env, undefined),
    { cwd: record.remoteCwd, loadSessionId: remoteSessionId, clientName: "orvlet runner attach", version: context.version },
    streamingSink(context, flags["--approvals"] ?? "deny"),
  );
  try {
    context.stdout.write("\n");
    if (!flags["--prompt"]) return 0;
    const stopReason = await client.prompt(flags["--prompt"]);
    context.stdout.write("\n");
    return stopReason === "end_turn" ? 0 : 1;
  } finally {
    await client.close();
  }
}

async function move(context: RunnerCommandContext, name: string, rest: readonly string[], direction: "to-runner" | "back"): Promise<number> {
  const includeSecrets = rest.includes("--include-secret-files");
  const args = rest.filter((arg) => arg !== "--include-secret-files");
  const remoteSessionId = direction === "back" ? args[0] : undefined;
  const flags = readFlags(direction === "back" ? args.slice(1) : args);
  const runner = await requireRunner(context.env, name);
  const io = { stdout: context.stdout, stderr: context.stderr, sink: streamingSink(context, flags["--approvals"] ?? "deny"), env: context.env, version: context.version };
  const nextStep = flags["--prompt"];
  if (direction === "to-runner") {
    const sessionId = flags["--session"];
    if (!sessionId) throw new Error("move needs --session <id>.");
    const { stopReason } = await moveTaskToRunner(io, { runnerName: name, runner, sessionId, cwd: resolve(context.cwd(), flags["--cwd"] ?? "."), includeSecrets, ...(nextStep ? { nextStep } : {}) });
    return stopReason === "end_turn" ? 0 : 1;
  }
  if (!remoteSessionId || remoteSessionId.startsWith("--")) throw new Error("move-back needs the runner session id.");
  const { stopReason } = await moveTaskBack(io, { runnerName: name, runner, remoteSessionId, ...(flags["--cwd"] ? { cwd: resolve(context.cwd(), flags["--cwd"]) } : {}), includeSecrets, ...(nextStep ? { nextStep } : {}) });
  return stopReason === "end_turn" ? 0 : 1;
}

export async function runRunnerCommand(context: RunnerCommandContext): Promise<number> {
  const [action, name, ...rest] = context.argv;
  try {
    switch (action) {
      case "list": {
        const file = await readRunners(context.env);
        const names = Object.keys(file.runners);
        if (names.length === 0) context.stdout.write("No runners.\n");
        for (const entry of names) {
          const runner = file.runners[entry]!;
          context.stdout.write(`${entry}  ${runner.user}@${runner.host}:${runner.port}  ${runner.orvletCommand}\n`);
        }
        return 0;
      }
      case "add":
        if (name) return await add(context, name, rest);
        break;
      case "remove":
        if (name) {
          const filePath = runnersFilePath(context.env);
          await withFileLock(filePath, async () => {
            const file = await readRunners(context.env);
            delete file.runners[name];
            await writeJsonFileAtomic(filePath, file);
          });
          context.stdout.write(`Removed runner ${name}.\n`);
          return 0;
        }
        break;
      case "check":
        if (name) {
          const runner = await requireRunner(context.env, name);
          const result = await runOnRunner(runner, context.env, `${runner.orvletCommand} --version`, { timeoutMs: 60_000 });
          if (result.code !== 0) {
            context.stderr.write(`Runner ${name} is not usable: ${result.stderr.trim() || `exit ${result.code}`}\n`);
            return 1;
          }
          context.stdout.write(`Runner ${name}: orvlet ${result.stdout.trim()}\n`);
          return 0;
        }
        break;
      case "handoff":
        if (name) return await handoff(context, name, rest);
        break;
      case "attach":
        if (name) return await attach(context, name, rest);
        break;
      // A task and its repository state between this Mac and a runner (specs/task-host-move.md).
      case "move":
        if (name) return await move(context, name, rest, "to-runner");
        break;
      case "move-back":
        if (name) return await move(context, name, rest, "back");
        break;
      default:
        break;
    }
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  context.stderr.write(RUNNER_USAGE);
  return 2;
}
