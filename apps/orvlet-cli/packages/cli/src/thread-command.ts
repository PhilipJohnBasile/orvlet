// `orvlet thread <list|start|send|show>` (specs/thread-cli.md, row 3029; specs/external-agents.md,
// row 3305): scriptable thread control over the running app's local MCP bridge.
import { resolve } from "node:path";
import type {
  McpBridgeMethod,
  McpBridgeParams,
  McpBridgeResult,
  McpBridgeTask,
  McpBridgeTaskDetail,
} from "@orvlet/shared/mcp-bridge";
import { MCP_BRIDGE_MAX_PROMPT_CHARS } from "@orvlet/shared/mcp-bridge";
import { callMcpBridge, McpBridgeClientError, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";
import { extractCwdOption } from "./cwd-option.js";
import { readStdinText } from "./stdin-text.js";
import { buildWaitTerminalJson, parseOutputSchemaOption } from "./thread-output-schema.js";
import { extractThreadModelOptions } from "./thread-model-options.js";

const START_TIMEOUT_MS = 50_000 + 30_000;
const SEND_TIMEOUT_MS = 50_000 + 30_000;
const READ_TIMEOUT_MS = 20_000;
const WORKTREE_TIMEOUT_MS = 120_000;
const WAIT_MAX_MS = 60 * 60_000;
const WAIT_POLL_MS = 1_000;
const PROJECT_READY_POLL_MS = 250;
const PROJECT_READY_TRIES = 40;
const MAX_GENERATED_THREAD_TITLE_CHARS = 80;

const USAGE = [
  "Usage: orvlet thread <list|start|send|show> [options]",
  "",
  "  list   [--project <path>] [--json]",
  "  start  [--project <path>] --message <text|-> [--provider <id>] [--model <id>]",
  "         [--option key=value ...] [--model-options <json>] [--worktree] [--title <text>]",
  "         [--generate-title] [--mode ask|plan] [--output-schema <file|json>] [--wait] [--json]",
  "         Child: --parent-task <id> --request-id <stable-id> [--external-agent <id>]",
  "  send   <task-id> <message|-> [--output-schema <file|json>] [--wait] [--json]",
  "  show   <task-id> [--json]",
  "",
  "Talks to the running Orvlet app; enable Settings > MCP > Use Orvlet from other apps first.",
  "start and send with --wait exit 0 on success, 1 on a failed or stopped run, and 2 when the",
  "thread waits for a human answer. Every subcommand accepts --bridge-file <path>.",
].join("\n");

type BridgeCall = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  timeoutMs: number,
) => Promise<McpBridgeResult<M>>;

export interface ThreadCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
  /** Test seam; the real bridge client by default. */
  callBridge?: BridgeCall;
  /** Optional title generator for `--generate-title`; falls back gracefully on failure. */
  generateTitle?: (input: { prompt: string; workspace: string; provider?: string; model?: string }) => Promise<string | null | undefined>;
}

interface Common {
  bridgeFile: string;
  json: boolean;
  rest: string[];
}

function readCommon(argv: readonly string[], context: ThreadCommandContext): Common | { error: string } {
  const rest: string[] = [];
  let bridgeFile: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--bridge-file") {
      bridgeFile = argv[index + 1];
      if (!bridgeFile) return { error: "--bridge-file needs a path." };
      index += 1;
    } else if (arg.startsWith("--bridge-file=")) {
      bridgeFile = arg.slice("--bridge-file=".length);
    } else if (arg === "--json") {
      json = true;
    } else {
      rest.push(arg);
    }
  }
  return { bridgeFile: bridgeFile ?? resolveMcpBridgeFilePath(context.env), json, rest };
}

function takeValue(args: string[], name: string): { value?: string; rest: string[] } | { error: string } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === name) {
      if (value !== undefined) return { error: `${name} was given twice.` };
      value = args[index + 1];
      if (value === undefined) return { error: `${name} needs a value.` };
      index += 1;
    } else if (arg.startsWith(`${name}=`)) {
      if (value !== undefined) return { error: `${name} was given twice.` };
      value = arg.slice(name.length + 1);
    } else {
      rest.push(arg);
    }
  }
  return { value, rest };
}

function takeFlag(args: string[], name: string): { found: boolean; rest: string[] } {
  const rest: string[] = [];
  let found = false;
  for (const arg of args) {
    if (arg === name) found = true;
    else rest.push(arg);
  }
  return { found, rest };
}

async function messageText(value: string, stdin: NodeJS.ReadableStream): Promise<string> {
  const text = value === "-" ? await readStdinText(stdin) : value;
  const trimmed = text.trim();
  if (!trimmed) throw new Error("The message is empty.");
  if (trimmed.length > MCP_BRIDGE_MAX_PROMPT_CHARS) {
    throw new Error(`The message is longer than ${MCP_BRIDGE_MAX_PROMPT_CHARS} characters.`);
  }
  return trimmed;
}

function printJson(stdout: NodeJS.WritableStream, value: unknown): void { stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
function statusOrder(task: McpBridgeTask): number { return task.since; }

/** Synthesizes a clean, concise thread title from a prompt without markdown, fences, or quotes. */
export function synthesizeConciseThreadTitle(prompt: string, maxChars = MAX_GENERATED_THREAD_TITLE_CHARS): string {
  const stripped = prompt.replace(/```[\s\S]*?```/gu, " ");
  const firstMeaningful =
    stripped
      .split(/\r?\n/u)
      .map((line) => line.trim().replace(/^#+\s*/u, "").replace(/^(?:please\s+|can\s+you\s+|could\s+you\s+|help\s+me\s+)/iu, ""))
      .find((line) => /[\p{L}\p{N}]/u.test(line)) ?? prompt;
  let cleaned = firstMeaningful.replace(/\s+/gu, " ").replace(/[*_`]+/gu, "").replace(/^[\s"'“”‘’]+|[\s"'“”‘’.,;:!?]+$/gu, "").trim();
  if (!cleaned) cleaned = oneLine(prompt, maxChars);
  if (cleaned.length > maxChars) {
    const cut = cleaned.slice(0, maxChars - 1);
    const space = cut.lastIndexOf(" ");
    cleaned = `${(space > maxChars / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }
  return cleaned.slice(0, 200);
}

function sanitizeTitleText(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned ? cleaned.slice(0, 200) : undefined;
}

function printTaskList(stdout: NodeJS.WritableStream, tasks: readonly McpBridgeTask[], workspace: string): void {
  if (tasks.length === 0) {
    stdout.write(`No threads in ${workspace}.\n`);
    return;
  }
  for (const task of tasks) {
    const model = task.model ? `  ${task.model}` : "";
    stdout.write(`${task.taskId}  ${task.status.padEnd(10)}${model}  ${oneLine(task.title || "Untitled task", 100)}\n`);
  }
}

function printTaskDetail(stdout: NodeJS.WritableStream, task: McpBridgeTaskDetail): void {
  stdout.write(`${task.taskId}  ${task.status}  ${oneLine(task.title, 120)}\n`);
  for (const item of task.items) {
    if (item.kind === "user") stdout.write(`\nYou: ${item.text}\n`);
    else if (item.kind === "assistant") stdout.write(`\nAssistant${item.streaming ? " (streaming)" : ""}: ${item.text}\n`);
    else stdout.write(`\nTool ${item.tool} (${item.status})${item.subject ? `: ${item.subject}` : ""}\n`);
  }
  if (task.pending) {
    const ask = task.pending.kind === "approval" ? task.pending.title : task.pending.prompt;
    stdout.write(`\nWaiting for you: ${task.pending.kind} — ${ask}\n`);
  }
  if (task.latestRunFailureReason) stdout.write(`\nError: ${task.latestRunFailureReason}\n`);
  if (task.output !== undefined) stdout.write(`\nOutput:\n${JSON.stringify(task.output, null, 2)}\n`);
  if (task.queuedMessages) stdout.write(`\nQueued messages: ${task.queuedMessages}\n`);
  if (task.olderItemsOmitted) stdout.write("\nOlder messages are omitted.\n");
}

async function waitForTask(call: BridgeCall, taskId: string, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream, json: boolean): Promise<number> {
  const deadline = Date.now() + WAIT_MAX_MS;
  let lastStatus = "";
  while (Date.now() < deadline) {
    let task: McpBridgeTaskDetail;
    try {
      task = (await call("tasks.read", { taskId }, READ_TIMEOUT_MS)).task;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no open orvlet window has this task|not_found|not found/iu.test(message)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, WAIT_POLL_MS));
        continue;
      }
      stderr.write(`${message}\n`);
      return 1;
    }
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      if (!json && task.status === "running") stdout.write(`Running ${taskId}…\n`);
    }
    if (task.status === "approval" || task.status === "question") {
      if (json) printJson(stdout, { taskId, status: task.status, pending: task.pending });
      else stdout.write(`Waiting for a human answer in ${taskId}: ${task.pending?.kind ?? task.status}.\n`);
      return 2;
    }
    if (task.status === "failed" || task.status === "stopped") {
      if (json) printJson(stdout, buildWaitTerminalJson(taskId, task));
      else {
        stdout.write(`The run ${task.status} in ${taskId}.\n`);
        if (task.latestRunFailureReason) stdout.write(`Error: ${task.latestRunFailureReason}\n`);
      }
      return 1;
    }
    if (task.status === "done") {
      if (json) printJson(stdout, buildWaitTerminalJson(taskId, task));
      else {
        stdout.write(`Done: ${taskId}.\n`);
        if (task.output !== undefined) stdout.write(`${JSON.stringify(task.output, null, 2)}\n`);
      }
      return 0;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, WAIT_POLL_MS));
  }
  stderr.write(`Gave up waiting for ${taskId} after an hour.\n`);
  return 1;
}

async function waitForWorkspace(call: BridgeCall, workspace: string): Promise<boolean> {
  for (let attempt = 0; attempt < PROJECT_READY_TRIES; attempt += 1) {
    const result = await call("workspaces.list", {}, READ_TIMEOUT_MS);
    if (result.workspaces.some((entry) => entry.workspace === workspace)) return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, PROJECT_READY_POLL_MS));
  }
  return false;
}

export async function runThreadCommand(context: ThreadCommandContext): Promise<number> {
  const located = extractCwdOption(context.argv, context.cwd);
  const common = readCommon(located.argv, context);
  if ("error" in common) {
    context.stderr.write(`${common.error}\n\n${USAGE}`);
    return 1;
  }
  const [command, ...commandArgs] = common.rest;
  if (!command || command === "--help" || command === "-h") {
    context.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  if (!["list", "start", "send", "show"].includes(command)) {
    context.stderr.write(`Unknown thread command: ${command}\n\n${USAGE}`);
    return 1;
  }
  const call: BridgeCall =
    context.callBridge ??
    ((method, params, timeoutMs) =>
      callMcpBridge(method, params, { bridgeFilePath: common.bridgeFile, client: { name: "orvlet thread", version: context.version }, timeoutMs }));
  try {
    if (command === "list") {
      const project = takeValue(commandArgs, "--project");
      if ("error" in project) throw new Error(project.error);
      if (project.rest.length > 0) throw new Error(`Unknown option: ${project.rest[0]}`);
      const workspace = resolve(located.cwd, project.value ?? ".");
      const result = await call("tasks.list", { workspace }, READ_TIMEOUT_MS);
      const tasks = [...result.tasks].sort((left, right) => statusOrder(right) - statusOrder(left));
      if (common.json) printJson(context.stdout, { workspace, tasks });
      else printTaskList(context.stdout, tasks, workspace);
      return 0;
    }
    if (command === "show") {
      const taskId = commandArgs[0];
      if (!taskId || commandArgs.length > 1) throw new Error("show takes one task id.");
      const result = await call("tasks.read", { taskId }, READ_TIMEOUT_MS);
      if (common.json) printJson(context.stdout, result.task);
      else printTaskDetail(context.stdout, result.task);
      return 0;
    }
    if (command === "send") {
      const outputSchemaFlag = takeValue(commandArgs, "--output-schema");
      if ("error" in outputSchemaFlag) throw new Error(outputSchemaFlag.error);
      const wait = takeFlag(outputSchemaFlag.rest, "--wait");
      const [taskId, messageArg, ...extra] = wait.rest;
      if (extra.length > 0) throw new Error(`Unknown option: ${extra[0]}`);
      if (!taskId || !messageArg || wait.rest.length > 2) throw new Error("send takes a task id and one message (quote it, or pass -).");
      const text = await messageText(messageArg, context.stdin);
      const outputSchema = outputSchemaFlag.value ? await parseOutputSchemaOption(outputSchemaFlag.value, located.cwd, text) : undefined;
      await call("tasks.send", { taskId, text, ...(outputSchema ? { outputSchema } : {}) }, SEND_TIMEOUT_MS);
      if (common.json && !wait.found) printJson(context.stdout, { taskId });
      else if (!wait.found) context.stdout.write(`Sent to ${taskId}.\n`);
      return wait.found ? await waitForTask(call, taskId, context.stdout, context.stderr, common.json) : 0;
    }
    const project = takeValue(commandArgs, "--project");
    if ("error" in project) throw new Error(project.error);
    const message = takeValue(project.rest, "--message");
    if ("error" in message) throw new Error(message.error);
    const provider = takeValue(message.rest, "--provider");
    if ("error" in provider) throw new Error(provider.error);
    const model = takeValue(provider.rest, "--model");
    if ("error" in model) throw new Error(model.error);
    const external = takeValue(model.rest, "--external-agent");
    if ("error" in external) throw new Error(external.error);
    const parent = takeValue(external.rest, "--parent-task");
    if ("error" in parent) throw new Error(parent.error);
    const assignment = takeValue(parent.rest, "--request-id");
    if ("error" in assignment) throw new Error(assignment.error);
    const title = takeValue(assignment.rest, "--title");
    if ("error" in title) throw new Error(title.error);
    const mode = takeValue(title.rest, "--mode");
    if ("error" in mode) throw new Error(mode.error);
    const outputSchemaFlag = takeValue(mode.rest, "--output-schema");
    if ("error" in outputSchemaFlag) throw new Error(outputSchemaFlag.error);
    const modelOptionsFlag = extractThreadModelOptions(outputSchemaFlag.rest);
    if ("error" in modelOptionsFlag) throw new Error(modelOptionsFlag.error);
    const worktree = takeFlag(modelOptionsFlag.rest, "--worktree");
    const generateTitleFlag = takeFlag(worktree.rest, "--generate-title");
    const wait = takeFlag(generateTitleFlag.rest, "--wait");
    if (wait.rest.length > 0) throw new Error(`Unknown option: ${wait.rest[0]}`);
    const explicitTitle = title.value !== undefined ? sanitizeTitleText(title.value) : undefined;
    if (title.value !== undefined && !explicitTitle) throw new Error("The title is empty.");
    if (modelOptionsFlag.modelOptions && (!provider.value || !model.value)) throw new Error("--option and --model-options require both --provider and --model.");
    if (mode.value && mode.value !== "ask" && mode.value !== "plan") throw new Error("--mode must be ask or plan.");
    if (!message.value) throw new Error("start needs --message <text|->.");
    const text = await messageText(message.value, context.stdin);
    const outputSchema = outputSchemaFlag.value ? await parseOutputSchemaOption(outputSchemaFlag.value, located.cwd, text) : undefined;
    const parentTaskId = parent.value ?? (assignment.value ? context.env.ORVLET_INVOKING_TASK_ID : undefined);
    if (Boolean(parentTaskId) !== Boolean(assignment.value)) throw new Error("A child start needs --parent-task and --request-id.");
    if (external.value && !parentTaskId) throw new Error("An external child needs --parent-task and --request-id.");
    if (external.value && (provider.value || model.value)) throw new Error("Choose an external agent or a provider/model pair.");
    if (parentTaskId && ((!external.value && (!provider.value || !model.value)) || mode.value === "plan")) throw new Error("A child needs an exact target and Ask mode.");
    if (parentTaskId && worktree.found && !external.value) throw new Error("A local child uses its parent's project; --worktree is for an external child.");
    let workspace = parentTaskId && !project.value && context.env.ORVLET_INVOKING_WORKSPACE_ID
      ? context.env.ORVLET_INVOKING_WORKSPACE_ID : resolve(located.cwd, project.value ?? ".");
    let generatedTitle: string | undefined;
    if (generateTitleFlag.found) {
      if (explicitTitle !== undefined) {
        generatedTitle = explicitTitle;
      } else {
        try {
          const candidate = context.generateTitle
            ? await context.generateTitle({ prompt: text, workspace, ...(provider.value ? { provider: provider.value } : {}), ...(model.value ? { model: model.value } : {}) })
            : synthesizeConciseThreadTitle(text);
          generatedTitle = sanitizeTitleText(candidate) ?? synthesizeConciseThreadTitle(text);
        } catch {
          generatedTitle = synthesizeConciseThreadTitle(text);
        }
      }
    }
    if (worktree.found && !external.value) {
      const created = await call("worktrees.create", { workspace, title: explicitTitle ?? generatedTitle ?? oneLine(text, 80) }, WORKTREE_TIMEOUT_MS);
      const added = await call("projects.add", { path: created.path }, READ_TIMEOUT_MS);
      workspace = added.workspace;
      if (!(await waitForWorkspace(call, workspace))) throw new Error(`Orvlet created ${created.path} but did not list it as a project.`);
      if (!common.json) context.stdout.write(`Worktree ${created.branch} at ${created.path}.\n`);
    }
    const started = await call(
      "tasks.start",
      {
        workspace,
        prompt: text,
        mode: mode.value === "plan" ? "plan" : "ask",
        ...(parentTaskId ? { delegation: { parentTaskId, requestId: assignment.value! } } : {}),
        ...(external.value ? { externalAgent: { agentId: external.value, useWorktree: worktree.found } } : {}),
        ...(provider.value ? { provider: provider.value } : {}),
        ...(model.value ? { model: model.value } : {}),
        ...(modelOptionsFlag.modelOptions ? { modelOptions: modelOptionsFlag.modelOptions } : {}),
        ...(outputSchema ? { outputSchema } : {}),
      },
      START_TIMEOUT_MS,
    );
    if (generatedTitle !== undefined) {
      try {
        await call("tasks.update", { taskId: started.taskId, title: generatedTitle }, READ_TIMEOUT_MS);
      } catch {
        // Graceful fallback: keep the started thread when title update fails or is declined.
      }
    }
    if (common.json && !wait.found) printJson(context.stdout, started);
    else if (!wait.found) context.stdout.write(`Started ${started.taskId} in ${started.workspace}.\n`);
    return wait.found ? await waitForTask(call, started.taskId, context.stdout, context.stderr, common.json) : 0;
  } catch (error) {
    context.stderr.write(`${error instanceof McpBridgeClientError || error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
