// `orvlet herd` (specs/herd.md, "CLI"): lists, reads, prompts, waits for and reports on the agent
// panes of a running Orvlet window over its Herd socket API. It never starts Orvlet or a server,
// never retries and loads no runtime; the socket must be turned on in Orvlet's settings.
import { lstat, readdir, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HERD_PANE_ID_ENV,
  HERD_SOCKET_ENV,
  herdSocketFolder,
  herdTokenPathFor,
  stripTerminalControls,
} from "@orvlet/shared/herd-socket";

export const HERD_USAGE = [
  "Usage: orvlet herd <command> [--socket <path>] [--json]",
  "",
  "  list                                   Panes of the Orvlet window and their agent status",
  "  pane read <pane> [--lines N]           Recent output of a pane (at most 500 lines)",
  "  pane send-text <pane> <text>           Types text into a pane",
  "  pane report [<pane>] --state <state>   Reports working, blocked, idle or unknown for a pane",
  "      [--agent <name>] [--source <id>] [--message <text>]",
  "  pane release [<pane>] [--source <id>]  Withdraws a report",
  "  pane hibernate <pane>                  Stops a Claude Code or Codex pane, keeping its session",
  "  pane hibernated                        Hibernated agents that can be woken",
  "  pane wake <hibernated id>              Starts the agent again with its session and scrollback",
  "  agent prompt <pane> <text>             Sends text and Enter to an agent pane",
  "  agent wait <pane> [--until done,idle] [--timeout <seconds>]",
  "  api snapshot                           Every pane, as JSON",
  "",
  "Needs Settings → Coding agents → Terminal agent socket for scripts in Orvlet. Inside an Orvlet",
  `terminal, ${HERD_SOCKET_ENV} and ${HERD_PANE_ID_ENV} name the socket and the pane.`,
  "",
].join("\n");

export interface HerdCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  home?: string;
}

class HerdCliError extends Error {}

type Parsed = { positionals: string[]; options: Map<string, string>; json: boolean };

const VALUE_OPTIONS = new Set(["--socket", "--lines", "--until", "--timeout", "--state", "--agent", "--source", "--message"]);

function parseArgs(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--json") json = true;
    else if (arg.startsWith("--") && arg.includes("=") && VALUE_OPTIONS.has(arg.slice(0, arg.indexOf("=")))) {
      options.set(arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1));
    } else if (VALUE_OPTIONS.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined) throw new HerdCliError(`${arg} needs a value.`);
      options.set(arg, value);
      index += 1;
    } else if (arg.startsWith("--")) throw new HerdCliError(`Unknown option: ${arg}`);
    else positionals.push(arg);
  }
  return { positionals, options, json };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A socket or token file that is not a symlink and belongs to this user. */
async function ownedEntry(path: string, kind: "socket" | "file"): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info || (kind === "socket" ? !info.isSocket() : !info.isFile())) return false;
  return typeof process.getuid !== "function" || info.uid === process.getuid();
}

async function resolveSocket(parsed: Parsed, context: HerdCommandContext): Promise<string> {
  const explicit = parsed.options.get("--socket") ?? context.env[HERD_SOCKET_ENV]?.trim();
  if (explicit) return explicit;
  const folder = herdSocketFolder(context.env, context.home ?? homedir());
  const names = await readdir(folder).catch(() => [] as string[]);
  const live: string[] = [];
  for (const name of names) {
    const pid = /^herd-(\d+)\.sock$/u.exec(name)?.[1];
    if (pid && processAlive(Number(pid)) && (await ownedEntry(join(folder, name), "socket"))) live.push(join(folder, name));
  }
  if (live.length === 1) return live[0] as string;
  if (live.length === 0) {
    throw new HerdCliError(
      "No Orvlet Herd socket is running. Turn on Settings → Coding agents → Terminal agent socket for scripts in Orvlet.",
    );
  }
  throw new HerdCliError(`Several Orvlet windows serve a Herd socket; choose one with --socket:\n${live.join("\n")}`);
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** One authenticated request; the connection is closed after the answer. */
async function call(socketPath: string, method: string, params: Record<string, unknown>, timeoutMs: number) {
  const tokenPath = herdTokenPathFor(socketPath);
  if (!(await ownedEntry(socketPath, "socket")) || !(await ownedEntry(tokenPath, "file"))) {
    throw new HerdCliError(`${socketPath} is not an Orvlet Herd socket of this user.`);
  }
  const token = (await readFile(tokenPath, "utf8")).trim();
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new HerdCliError(`Orvlet did not answer ${method} in time.`));
    }, timeoutMs);
    const finish = (outcome: () => void) => {
      clearTimeout(timer);
      socket.destroy();
      outcome();
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ id: "hello", method: "hello", params: { token } })}\n`);
      socket.write(`${JSON.stringify({ id: "call", method, params })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_RESPONSE_BYTES) return finish(() => reject(new HerdCliError("The answer is too long.")));
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        let line: { id?: string; result?: Record<string, unknown>; error?: { code: string; message: string } };
        try {
          line = JSON.parse(buffer.slice(0, newline)) as typeof line;
        } catch {
          return finish(() => reject(new HerdCliError("Orvlet sent an answer that is not JSON.")));
        }
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line.error) {
          const error = line.error;
          return finish(() => reject(new HerdCliError(`${error.code}: ${error.message}`)));
        }
        if (line.id === "call" && line.result) {
          const result = line.result;
          return finish(() => resolve(result));
        }
      }
    });
    socket.on("error", (error) => finish(() => reject(new HerdCliError(`Cannot reach ${socketPath}: ${error.message}`))));
    socket.on("close", () => finish(() => reject(new HerdCliError("Orvlet closed the connection."))));
  });
}

function paneArg(parsed: Parsed, index: number, env: NodeJS.ProcessEnv, required: boolean): string {
  const pane = parsed.positionals[index] ?? (required ? undefined : env[HERD_PANE_ID_ENV]?.trim());
  if (!pane) throw new HerdCliError(required ? "Name a pane (see `orvlet herd list`)." : `Name a pane, or run this in an Orvlet terminal (${HERD_PANE_ID_ENV}).`);
  return pane;
}

function textArg(parsed: Parsed, index: number): string {
  const text = parsed.positionals.slice(index).join(" ");
  if (!text) throw new HerdCliError("Give the text to send.");
  return text;
}

function formatPanes(panes: Array<Record<string, unknown>>): string {
  if (panes.length === 0) return "No panes.\n";
  return `${panes
    .map((pane) =>
      // Socket text is printed without control characters or escape sequences (specs/herd.md).
      [pane.pane_id, pane.agent_status, pane.agent ?? "-", pane.cwd ?? ""].map((value) => stripTerminalControls(String(value))).join("\t"),
    )
    .join("\n")}\n`;
}

async function runHerd(parsed: Parsed, context: HerdCommandContext): Promise<{ result: Record<string, unknown>; text?: string }> {
  const [group, action] = parsed.positionals;
  const socket = await resolveSocket(parsed, context);
  const request = (method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000) =>
    call(socket, method, params, timeoutMs);
  if (group === "list") {
    const result = await request("pane.list");
    return { result, text: formatPanes(result.panes as Array<Record<string, unknown>>) };
  }
  if (group === "api" && action === "snapshot") return { result: await request("api.snapshot") };
  if (group === "pane" && action === "read") {
    const lines = parsed.options.has("--lines") ? Number(parsed.options.get("--lines")) : undefined;
    if (lines !== undefined && (!Number.isInteger(lines) || lines < 1)) throw new HerdCliError("--lines takes a positive whole number.");
    const result = await request("pane.read", { pane_id: paneArg(parsed, 2, context.env, true), ...(lines ? { lines } : {}) });
    const text = (result.read as { text: string }).text;
    return { result, text: text.endsWith("\n") ? text : `${text}\n` };
  }
  if (group === "pane" && action === "send-text") {
    return { result: await request("pane.send_text", { pane_id: paneArg(parsed, 2, context.env, true), text: textArg(parsed, 3) }), text: "" };
  }
  if (group === "agent" && action === "prompt") {
    return { result: await request("agent.prompt", { target: paneArg(parsed, 2, context.env, true), text: textArg(parsed, 3) }), text: "" };
  }
  if (group === "pane" && action === "report") {
    const state = parsed.options.get("--state");
    if (!state) throw new HerdCliError("--state is required: working, blocked, idle or unknown.");
    const result = await request("pane.report_agent", {
      pane_id: paneArg(parsed, 2, context.env, false),
      source: parsed.options.get("--source") ?? "orvlet-cli",
      agent: parsed.options.get("--agent") ?? "agent",
      state,
      ...(parsed.options.has("--message") ? { message: parsed.options.get("--message") } : {}),
    });
    return { result, text: "" };
  }
  if (group === "pane" && action === "release") {
    const params = { pane_id: paneArg(parsed, 2, context.env, false), source: parsed.options.get("--source") ?? "orvlet-cli" };
    return { result: await request("pane.release_agent", params), text: "" };
  }
  if (group === "pane" && action === "hibernate") {
    const result = await request("pane.hibernate", { pane_id: paneArg(parsed, 2, context.env, true) });
    const pane = result.pane as { hibernated_id: string; label: string; session_id: string; agent: string };
    return { result, text: `${pane.label} hibernated (${pane.hibernated_id}); wake with: orvlet herd pane wake ${pane.hibernated_id}\n` };
  }
  if (group === "pane" && action === "hibernated") {
    const result = await request("pane.hibernated");
    const panes = result.panes as Array<Record<string, unknown>>;
    return {
      result,
      text: panes.length === 0
        ? "No hibernated agents.\n"
        : `${panes.map((pane) => [pane.hibernated_id, pane.agent, pane.session_id, pane.cwd].map((value) => stripTerminalControls(String(value))).join("\t")).join("\n")}\n`,
    };
  }
  if (group === "pane" && action === "wake") {
    const id = parsed.positionals[2];
    if (!id) throw new HerdCliError("Name the hibernated id (see `orvlet herd pane hibernated`).");
    const result = await request("pane.wake", { hibernated_id: id }, 30_000);
    const pane = result.pane as { pane_id: string; cwd: string };
    return { result, text: `${stripTerminalControls(String(pane.pane_id))}\twoken\t${stripTerminalControls(String(pane.cwd))}\n` };
  }
  if (group === "agent" && action === "wait") {
    const until = (parsed.options.get("--until") ?? "done,idle").split(",").map((state) => state.trim()).filter(Boolean);
    const seconds = Number(parsed.options.get("--timeout") ?? "600");
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) throw new HerdCliError("--timeout takes 1 to 600 seconds.");
    const result = await request("agent.wait", { target: paneArg(parsed, 2, context.env, true), until, timeout_ms: seconds * 1000 }, seconds * 1000 + 5_000);
    const status = (result.event as { data?: { agent_status?: string } } | undefined)?.data?.agent_status;
    return { result, text: status ? `${status}\n` : "" };
  }
  throw new HerdCliError(`Unknown command: herd ${parsed.positionals.join(" ")}`.trim());
}

export async function runHerdCommand(context: HerdCommandContext): Promise<number> {
  if (context.argv.length === 0 || context.argv.includes("--help") || context.argv.includes("-h")) {
    (context.argv.length === 0 ? context.stderr : context.stdout).write(HERD_USAGE);
    return context.argv.length === 0 ? 1 : 0;
  }
  try {
    const parsed = parseArgs(context.argv);
    const { result, text } = await runHerd(parsed, context);
    context.stdout.write(parsed.json || text === undefined ? `${JSON.stringify(result, null, 2)}\n` : text);
    return 0;
  } catch (error) {
    if (!(error instanceof HerdCliError)) throw error;
    context.stderr.write(`${error.message}\n`);
    return 1;
  }
}
