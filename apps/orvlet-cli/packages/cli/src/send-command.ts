// `orvlet send <task-id> <message | ->` (specs/headless-cli.md): posts a message to a task open in
// the running app through the MCP bridge (`tasks.send`, specs/mcp-server-mode.md). The user confirms
// it in Orvlet; this command never retries, never queues for later and never loads a runtime.
import { MCP_BRIDGE_MAX_PROMPT_CHARS } from "@orvlet/shared/mcp-bridge";
import { callMcpBridge, McpBridgeClientError, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";
import { readStdinText } from "./stdin-text.js";

/** The confirmation sheet waits 50 seconds; the window then has 20 more to send it. */
const SEND_TIMEOUT_MS = 50_000 + 30_000;

export const SEND_USAGE = [
  "Usage: orvlet send <task-id> <message | -> [--bridge-file <path>]",
  "",
  "Posts a message to a task open in the running Orvlet app. Needs Settings → MCP → Use Orvlet from",
  "other apps; you confirm the message in Orvlet before it is sent. Use - to read it from standard input.",
  "",
].join("\n");

export interface SendCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
}

function parse(argv: readonly string[]): { taskId: string; message: string; bridgeFile?: string } | { error: string } | { help: true } {
  const positionals: string[] = [];
  let bridgeFile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--bridge-file") {
      bridgeFile = argv[index + 1];
      if (!bridgeFile) return { error: "--bridge-file needs a path." };
      index += 1;
    } else if (arg.startsWith("--bridge-file=")) {
      bridgeFile = arg.slice("--bridge-file=".length);
    } else if (arg !== "-" && arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 2) return { error: "send takes a task id and one message (quote it, or pass -)." };
  return { taskId: positionals[0] as string, message: positionals[1] as string, ...(bridgeFile ? { bridgeFile } : {}) };
}

export async function runSendCommand(context: SendCommandContext): Promise<number> {
  const parsed = parse(context.argv);
  if ("help" in parsed) {
    context.stdout.write(SEND_USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${SEND_USAGE}`);
    return 1;
  }
  let text: string;
  try {
    text = parsed.message === "-" ? await readStdinText(context.stdin) : parsed.message;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  text = text.trim();
  if (!text) {
    context.stderr.write("The message is empty. Nothing was sent.\n");
    return 1;
  }
  if (text.length > MCP_BRIDGE_MAX_PROMPT_CHARS) {
    context.stderr.write(`The message is longer than ${MCP_BRIDGE_MAX_PROMPT_CHARS} characters. Nothing was sent.\n`);
    return 1;
  }
  try {
    await callMcpBridge(
      "tasks.send",
      { taskId: parsed.taskId, text },
      {
        bridgeFilePath: parsed.bridgeFile ?? resolveMcpBridgeFilePath(context.env),
        client: { name: "orvlet send", version: context.version },
        timeoutMs: SEND_TIMEOUT_MS,
      },
    );
  } catch (error) {
    const message = error instanceof McpBridgeClientError || error instanceof Error ? error.message : String(error);
    context.stderr.write(`${message}\n`);
    return 1;
  }
  context.stdout.write(`Sent to ${parsed.taskId}.\n`);
  return 0;
}
