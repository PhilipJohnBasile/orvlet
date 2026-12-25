// `orvlet env run | tasks | task | fetch | diff | apply` (specs/cloud-runner-sessions.md): move a task
// to a runner the user owns, follow it, bring its work back as a new local branch, show the runner's
// changes and apply them to the working tree. The implementation is `@orvlet/shared/node/runner-tasks`,
// shared with the desktop Local Host; this module parses arguments and prints.

import { parseArgs } from "node:util";
import {
  RUNNER_TASK_ID_PATTERN,
  RUNNER_TASK_MODES,
  RunnerTaskError,
  applyRunnerTask,
  describeState,
  diffRunnerTask,
  fetchRunnerTask,
  findRunnerTask,
  listRunnerTasks,
  readRunnerTask,
  startRunnerTask,
  type RunnerTaskHost,
  type RunnerTaskMode,
} from "@orvlet/shared/node/runner-tasks";
import { usage, writeLine, type EnvCommandContext } from "./env-command.js";
import { formatConversationForRunner } from "./runner-conversation.js";

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

function host(context: EnvCommandContext): RunnerTaskHost {
  return { env: context.env };
}

async function runCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      "from-session": { type: "string" },
      continue: { type: "boolean" },
      mode: { type: "string" },
      "with-history": { type: "boolean" },
    },
  });
  const [name, ...instructionParts] = positionals;
  if (!name) return usage(context, "orvlet env run <name> [--from-session <id> | --continue] [--mode plan|build|edit|yolo] [--with-history] [<instruction> | -]");
  if (values["from-session"] && values.continue) return usage(context, "use --from-session or --continue, not both");
  const mode = (values.mode ?? "edit") as RunnerTaskMode;
  if (!RUNNER_TASK_MODES.includes(mode)) return usage(context, `unsupported --mode ${values.mode}`);
  let instruction = instructionParts.join(" ").trim();
  if (instruction === "-") instruction = (await readStdin(context.stdin)).trim();

  let conversation: string | undefined;
  let localSessionId: string | undefined;
  if (values["from-session"] || values.continue) {
    const { readLocalSessionConversation } = await import("@orvlet/bootstrap");
    const found = await readLocalSessionConversation({
      workingDirectory: context.cwd,
      env: context.env,
      ...(values["from-session"] ? { sessionId: values["from-session"] } : { latest: true }),
    });
    if (!found) {
      writeLine(context.stderr, values["from-session"] ? `No local task ${values["from-session"]}.` : "No local task in this folder.");
      return 1;
    }
    conversation = formatConversationForRunner(found);
    localSessionId = found.sessionId;
  }
  if (!conversation && !instruction) {
    return usage(context, "orvlet env run needs an instruction, --from-session <id> or --continue");
  }
  if (mode === "yolo") writeLine(context.stderr, "Full access: the runner task runs tools without asking.");

  const { record } = await startRunnerTask(host(context), {
    environment: name,
    cwd: context.cwd,
    instruction,
    ...(conversation !== undefined ? { conversation } : {}),
    ...(localSessionId ? { localSessionId } : {}),
    mode,
    history: values["with-history"] === true,
    onSnapshot: (snapshot) => {
      if (snapshot.history) {
        writeLine(
          context.stderr,
          "Sending the repository's history: files committed earlier travel with it, including any secret committed and later removed.",
        );
      }
      if (snapshot.leftOut.length > 0) writeLine(context.stderr, `Left out (may contain secrets): ${snapshot.leftOut.join(", ")}`);
    },
  });
  writeLine(context.stdout, `Started runner task ${record.id} on ${record.environment} (${record.runnerIdentity}) in ${mode} mode.`);
  writeLine(context.stdout, `Follow it with: orvlet env task ${record.id}`);
  writeLine(context.stdout, `Bring it back with: orvlet env fetch ${record.id}`);
  return 0;
}

async function tasksCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: true });
  const entries = await listRunnerTasks(host(context), positionals[0] ? { environment: positionals[0] } : {});
  if (values.json) {
    writeLine(context.stdout, JSON.stringify({ tasks: entries.map(({ record, live, note }) => ({ ...record, live, note })) }));
    return 0;
  }
  if (entries.length === 0) {
    writeLine(context.stdout, "No runner tasks.");
    return 0;
  }
  for (const { record, live, note } of entries) {
    writeLine(
      context.stdout,
      `${record.id}\t${record.environment}\t${record.startedAt}\t${note ?? describeState(live ?? undefined)}${record.fetchedBranch ? `\tfetched into ${record.fetchedBranch}` : ""}${record.appliedAt ? `\tapplied ${record.appliedAt}` : ""}`,
    );
  }
  return 0;
}

/** The record named by the first argument; prints the usage line for a malformed id. */
async function recordFor(context: EnvCommandContext, id: string | undefined) {
  if (!id || !RUNNER_TASK_ID_PATTERN.test(id)) {
    usage(context, "a runner task id (r- and 12 hexadecimal characters)");
    return undefined;
  }
  return await findRunnerTask(host(context), id);
}

async function taskCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: true });
  const record = await recordFor(context, positionals[0]);
  if (!record) return 1;
  const { detail, note } = await readRunnerTask(host(context), record);
  if (!detail) {
    if (values.json) writeLine(context.stdout, JSON.stringify({ ...record, note }));
    else writeLine(context.stdout, `${record.id} on ${record.environment}: ${note}; not queried.`);
    return 0;
  }
  if (values.json) {
    writeLine(context.stdout, JSON.stringify({ ...record, ...detail }));
    return 0;
  }
  writeLine(context.stdout, `${record.id} on ${record.environment} (${record.runnerIdentity}): ${describeState(detail.live)}`);
  writeLine(context.stdout, `Started ${record.startedAt} in ${record.mode} mode from ${record.localRoot}.`);
  if (detail.remoteSessionId) {
    writeLine(context.stdout, `Runner session: ${detail.remoteSessionId} (continue it on the runner in ${record.remotePath}/work with orvlet --resume ${detail.remoteSessionId})`);
  }
  if (detail.lastMessage) writeLine(context.stdout, `Final message:\n${detail.lastMessage}`);
  if (detail.stderrTail && detail.live?.state !== "running") writeLine(context.stdout, `Last lines of stderr.log:\n${detail.stderrTail}`);
  return 0;
}

async function fetchCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const record = await recordFor(context, args[0]);
  if (!record) return 1;
  const fetched = await fetchRunnerTask(host(context), record);
  if (fetched.leftOut.length > 0) writeLine(context.stderr, `Left out (may contain secrets): ${fetched.leftOut.join(", ")}`);
  writeLine(context.stdout, `Fetched ${record.id} into the branch ${fetched.branch}. Your current branch and files are unchanged.`);
  if (fetched.stat) writeLine(context.stdout, fetched.stat);
  writeLine(context.stdout, `Review it with: git diff ${record.baseCommit.slice(0, 12)}..${fetched.branch}`);
  writeLine(context.stdout, `Only the runner's changes: orvlet env diff ${record.id}`);
  return 0;
}

async function diffCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], options: { stat: { type: "boolean" } }, allowPositionals: true });
  const record = await recordFor(context, positionals[0]);
  if (!record) return 1;
  const changes = await diffRunnerTask(host(context), record);
  if (changes.files.length === 0) {
    writeLine(context.stdout, "The runner made no changes.");
    return 0;
  }
  if (values.stat) writeLine(context.stdout, changes.stat);
  else context.stdout.write(changes.patch);
  return 0;
}

async function applyCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const record = await recordFor(context, args[0]);
  if (!record) return 1;
  if (args.length > 1) return usage(context, "orvlet env apply <id>");
  const applied = await applyRunnerTask(host(context), record);
  if (!applied.changed) {
    writeLine(context.stdout, "The runner made no changes.");
    return 0;
  }
  writeLine(context.stdout, `Applied ${record.id} to ${record.localRoot}: ${applied.files.length} ${applied.files.length === 1 ? "file" : "files"} changed. Nothing was committed.`);
  if (applied.stat) writeLine(context.stdout, applied.stat);
  return 0;
}

export type RunnerTaskCommand = "run" | "tasks" | "task" | "fetch" | "diff" | "apply";

export async function runRunnerTaskCommand(context: EnvCommandContext, command: RunnerTaskCommand, args: readonly string[]): Promise<number> {
  try {
    switch (command) {
      case "run":
        return await runCommand(context, args);
      case "tasks":
        return await tasksCommand(context, args);
      case "task":
        return await taskCommand(context, args);
      case "fetch":
        return await fetchCommand(context, args);
      case "diff":
        return await diffCommand(context, args);
      case "apply":
        return await applyCommand(context, args);
    }
  } catch (error) {
    if (!(error instanceof RunnerTaskError)) throw error;
    writeLine(context.stderr, error.message);
    return error.exitCode;
  }
}
