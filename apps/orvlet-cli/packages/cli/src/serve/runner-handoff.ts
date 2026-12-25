// Moving a local task to a runner (specs/headless-server.md, "Handoff"): read the local transcript
// through `session/load`, copy the Git-visible files over SSH, start a runner session with the
// transcript as context, and record the remote session under its remote workspace identity.
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { buildRemoteWorkspaceIdentity } from "@orvlet/shared";
import { listGitVisibleFiles, selectHandoffFiles, type HandoffFileSelection } from "@orvlet/shared/node";
import { localAcpCommand, runOnRunner, shQuote } from "./acp-launch.js";
import { AcpSessionClient, type AcpSessionSink } from "./acp-session.js";
import type { AcpCommand } from "./acp-process.js";
import {
  readJsonFile,
  runnerSessionsFilePath,
  runnerSessionsFileSchema,
  type RunnerConfig,
  type RunnerSessionRecord,
} from "./config-files.js";
import { withFileLock, writeJsonFileAtomic } from "./file-io.js";

const MAX_TRANSCRIPT_CHARS = 200_000;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

const refuseApprovals: AcpSessionSink["permission"] = async () => "cancelled";

/** The stored session's user and agent text, oldest first, cut from the front to the limit. */
export async function readLocalTranscript(env: NodeJS.ProcessEnv, cwd: string, sessionId: string, version: string): Promise<string> {
  return await readTranscript(localAcpCommand(env, undefined, cwd), cwd, sessionId, "orvlet runner handoff", version);
}

/** The same transcript from any ACP agent (this Mac's or a runner's) that stores the session. */
export async function readTranscript(command: AcpCommand, cwd: string, sessionId: string, clientName: string, version: string): Promise<string> {
  const parts: Array<{ role: "User" | "Assistant"; text: string }> = [];
  const add = (role: "User" | "Assistant", text: string) => {
    const last = parts.at(-1);
    if (last && last.role === role) last.text += text;
    else parts.push({ role, text });
  };
  const client = await AcpSessionClient.open(
    command,
    { cwd, loadSessionId: sessionId, clientName, version },
    {
      update: (update) => {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text !== "string") return;
        if (update.sessionUpdate === "user_message_chunk") add("User", text);
        else if (update.sessionUpdate === "agent_message_chunk") add("Assistant", text);
      },
      permission: refuseApprovals,
    },
  );
  await client.close();
  const transcript = parts.map((part) => `${part.role}: ${part.text.trim()}`).join("\n\n");
  return transcript.length > MAX_TRANSCRIPT_CHARS ? transcript.slice(transcript.length - MAX_TRANSCRIPT_CHARS) : transcript;
}

function tarFiles(cwd: string, list: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-c", "-f", "-", "--no-recursion", "--null", "-T", "-"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) {
        child.kill("SIGTERM");
        reject(new Error("The project is larger than 512 MiB; handoff copies at most that much."));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`tar failed: ${stderr.trim()}`))));
    child.stdin.end(list);
  });
}

/** `~/x` becomes `"$HOME"/'x'` so the remote shell expands the home folder; other paths are quoted. */
export function remotePathExpression(path: string): string {
  if (path === "~") return `"$HOME"`;
  if (path.startsWith("~/")) return `"$HOME"/${shQuote(path.slice(2))}`;
  return shQuote(path);
}

// The file rule is shared with the desktop's Move to runner (specs/cloud-runner-sessions.md); the
// secret files are left out unless `--include-secret-files`.
export { selectHandoffFiles, type HandoffFileSelection };

export async function copyWorkspaceToRunner(
  runner: RunnerConfig,
  env: NodeJS.ProcessEnv,
  localCwd: string,
  folderName: string,
  options: { includeSecrets?: boolean } = {},
): Promise<{ remoteCwd: string; selection: HandoffFileSelection }> {
  const listed = await listGitVisibleFiles(localCwd, `${localCwd} is not a Git repository; handoff copies the files Git sees.`);
  const selection = await selectHandoffFiles(localCwd, listed, options.includeSecrets === true);
  const archive = await tarFiles(localCwd, Buffer.from(selection.files.map((file) => `${file}\0`).join(""), "utf8"));
  const target = `${remotePathExpression(runner.workspaceRoot)}/${shQuote(folderName)}`;
  const prepared = await runOnRunner(runner, env, `mkdir -p ${target} && cd ${target} && pwd -P`);
  if (prepared.code !== 0) throw new Error(`The runner folder could not be created: ${prepared.stderr.trim()}`);
  const remoteCwd = prepared.stdout.trim().split("\n").at(-1)!;
  const extracted = await runOnRunner(runner, env, `tar -x -f - -C ${shQuote(remoteCwd)}`, { input: archive, timeoutMs: 10 * 60_000 });
  if (extracted.code !== 0) throw new Error(`The files could not be copied: ${extracted.stderr.trim()}`);
  return { remoteCwd, selection };
}

export function handoffPrompt(transcript: string, localCwd: string): string {
  return [
    `This task was moved to this machine from another computer (folder ${basename(localCwd)}). The project files were copied into the current folder.`,
    "Earlier conversation:",
    "<earlier-conversation>",
    transcript || "(empty)",
    "</earlier-conversation>",
    "Continue the task from where it stopped. Start by summarizing the state in one or two sentences.",
  ].join("\n\n");
}

export function runnerWorkspaceIdentity(runner: RunnerConfig, remoteCwd: string): string {
  return buildRemoteWorkspaceIdentity(remoteCwd, { kind: "ssh", host: runner.host, port: runner.port, username: runner.user });
}

export async function recordRunnerSession(env: NodeJS.ProcessEnv, record: RunnerSessionRecord): Promise<void> {
  const filePath = runnerSessionsFilePath(env);
  await withFileLock(filePath, async () => {
    const file = await readJsonFile(filePath, runnerSessionsFileSchema, { version: 1, sessions: [] });
    file.sessions = [...file.sessions.filter((entry) => entry.remoteSessionId !== record.remoteSessionId || entry.runner !== record.runner || entry.workspaceIdentity.trim() !== record.workspaceIdentity.trim()), record].slice(-1000);
    await writeJsonFileAtomic(filePath, file);
  });
}

export async function findRunnerSession(
  env: NodeJS.ProcessEnv,
  runnerName: string,
  remoteSessionId: string,
  runner?: RunnerConfig,
): Promise<RunnerSessionRecord | undefined> {
  const file = await readJsonFile(runnerSessionsFilePath(env), runnerSessionsFileSchema, { version: 1, sessions: [] });
  const candidates = file.sessions.filter((entry) => entry.runner === runnerName && entry.remoteSessionId === remoteSessionId);
  const matches = runner
    ? candidates.filter((entry) => entry.workspaceIdentity.trim() === runnerWorkspaceIdentity(runner, entry.remoteCwd))
    : candidates;
  if (matches.length > 1) {
    throw new Error("The recorded runner session is ambiguous across workspace identities. Select a distinct remote session.");
  }
  if (runner && candidates.length > 0 && matches.length === 0) {
    throw new Error("The recorded runner session belongs to another SSH host. Restore its original runner configuration before attaching.");
  }
  return matches[0];
}
