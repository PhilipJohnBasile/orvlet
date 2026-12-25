// `orvlet read-state <task-id> [--set read|unread --revision <revision>] [--json]` (ledger row 1840;
// specs/task-quick-actions.md, "Read-state receipts"): reads or changes the read/unread receipt of a task
// open in the running app through the local bridge (`tasks.readReceipt`, `tasks.setReadReceipt`,
// specs/mcp-server-mode.md). A change must carry the revision the caller read; a stale revision changes
// nothing, prints the current receipt and exits with 2. It loads no runtime and never retries.
import { callMcpBridge, McpBridgeClientError, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";

export const READ_STATE_USAGE = [
  "Usage: orvlet read-state <task-id> [--set read|unread --revision <revision>] [--json] [--bridge-file <path>]",
  "",
  "Prints the read/unread receipt of a task open in the running Orvlet app: its state, when its first",
  "unread result arrived, and the revision to send back. With --set, changes the receipt only if",
  "--revision is still the current one; otherwise nothing changes, the current receipt is printed and the",
  "exit code is 2. Needs Settings → MCP → Use Orvlet from other apps.",
  "",
].join("\n");

export interface ReadStateCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
}

interface Receipt {
  taskId: string;
  state: "read" | "unread";
  firstUnreadAt?: number;
  revision: string;
}

type Parsed =
  | { taskId: string; set?: "read" | "unread"; revision?: string; json: boolean; bridgeFile?: string }
  | { error: string }
  | { help: true };

function parse(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  let set: "read" | "unread" | undefined;
  let revision: string | undefined;
  let json = false;
  let bridgeFile: string | undefined;
  const value = (index: number): string | undefined => {
    const next = argv[index + 1];
    return next === undefined || next.startsWith("--") ? undefined : next;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--json") json = true;
    else if (arg === "--set" || arg.startsWith("--set=")) {
      const raw = arg === "--set" ? value(index) : arg.slice("--set=".length);
      if (arg === "--set") index += 1;
      if (raw !== "read" && raw !== "unread") return { error: "--set takes read or unread." };
      set = raw;
    } else if (arg === "--revision" || arg.startsWith("--revision=")) {
      const raw = arg === "--revision" ? value(index) : arg.slice("--revision=".length);
      if (arg === "--revision") index += 1;
      if (!raw) return { error: "--revision needs the revision printed by the last read." };
      revision = raw;
    } else if (arg === "--bridge-file" || arg.startsWith("--bridge-file=")) {
      const raw = arg === "--bridge-file" ? value(index) : arg.slice("--bridge-file=".length);
      if (arg === "--bridge-file") index += 1;
      if (!raw) return { error: "--bridge-file needs a path." };
      bridgeFile = raw;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else positionals.push(arg);
  }
  if (positionals.length !== 1) return { error: "read-state takes one task id." };
  if (set && !revision) return { error: "Changing the read state needs --revision (the revision of your last read), so a newer change is never overwritten." };
  if (revision && !set) return { error: "--revision is used with --set." };
  return { taskId: positionals[0] as string, ...(set ? { set } : {}), ...(revision ? { revision } : {}), json, ...(bridgeFile ? { bridgeFile } : {}) };
}

function describe(receipt: Receipt): string {
  const since = receipt.firstUnreadAt === undefined ? "" : ` (first unread result at ${new Date(receipt.firstUnreadAt).toISOString()})`;
  return `${receipt.taskId}: ${receipt.state}${since}\nrevision: ${receipt.revision}\n`;
}

export async function runReadStateCommand(context: ReadStateCommandContext): Promise<number> {
  const parsed = parse(context.argv);
  if ("help" in parsed) {
    context.stdout.write(READ_STATE_USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${READ_STATE_USAGE}`);
    return 1;
  }
  const options = {
    bridgeFilePath: parsed.bridgeFile ?? resolveMcpBridgeFilePath(context.env),
    client: { name: "orvlet read-state", version: context.version },
  };
  try {
    if (!parsed.set) {
      const result = (await callMcpBridge("tasks.readReceipt", { taskId: parsed.taskId }, options)) as { receipt: Receipt };
      context.stdout.write(parsed.json ? `${JSON.stringify(result.receipt)}\n` : describe(result.receipt));
      return 0;
    }
    const result = (await callMcpBridge(
      "tasks.setReadReceipt",
      { taskId: parsed.taskId, read: parsed.set === "read", revision: parsed.revision as string },
      options,
    )) as { status: "ok" | "conflict"; receipt: Receipt };
    if (result.status === "conflict") {
      context.stderr.write("The task changed since that revision. Nothing was changed; this is its current read state.\n");
      context.stdout.write(parsed.json ? `${JSON.stringify({ status: "conflict", receipt: result.receipt })}\n` : describe(result.receipt));
      return 2;
    }
    context.stdout.write(parsed.json ? `${JSON.stringify({ status: "ok", receipt: result.receipt })}\n` : describe(result.receipt));
    return 0;
  } catch (error) {
    const message = error instanceof McpBridgeClientError || error instanceof Error ? error.message : String(error);
    context.stderr.write(`${message}\n`);
    return 1;
  }
}
