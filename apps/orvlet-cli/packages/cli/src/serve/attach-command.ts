// `orvlet attach` (specs/headless-server.md): a terminal client of a running `orvlet serve` over
// its HTTP API, so it also works through an SSH tunnel. It prints a run's events, sends typed lines
// as messages and answers approvals with /allow <n> or /deny. It never answers anything on its own.
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { resolveServeToken } from "./api-command.js";
import { serveStateDir } from "./config-files.js";

export interface AttachCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
}

export const ATTACH_USAGE = `Usage: orvlet attach [<run-id>] [--url <http://127.0.0.1:4747>] [--token-file <path>]
       orvlet attach --new [--agent <id>] [--cwd <dir>] [--mode build|edit|plan] <prompt>

Attached: type a message to send it, /allow <n> or /deny to answer an approval, /cancel to cancel the
turn, /quit to detach (the run keeps going).
`;

interface Event {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

class ServeHttpClient {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  async call(method: string, path: string, body?: unknown, grant?: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(grant ? { "x-orvlet-run-grant": grant } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error((data.error as { message?: string } | undefined)?.message ?? response.statusText);
    return data;
  }

  async *events(runId: string, signal: AbortSignal): AsyncGenerator<Event> {
    const response = await fetch(`${this.url}/v1/runs/${encodeURIComponent(runId)}/events`, {
      headers: { authorization: `Bearer ${this.token}`, accept: "text/event-stream" },
      signal,
    });
    if (!response.ok || !response.body) throw new Error(`Cannot follow run ${runId} (${response.status}).`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        if (data) yield JSON.parse(data) as Event;
      }
    }
  }
}

function render(event: Event): string {
  const data = event.data;
  switch (event.type) {
    case "agent_message_chunk":
      return String(data.text ?? "");
    case "user_message":
      return `\n> ${String(data.text ?? "")}\n`;
    case "tool_call":
      return `\n[tool] ${String(data.title ?? data.toolCallId ?? "")}\n`;
    case "approval_requested": {
      const options = (data.options as Array<{ name: string }> | undefined) ?? [];
      return `\n[approval ${String(data.approvalId)}] ${String(data.title ?? "")}\n${options.map((option, index) => `  ${index + 1}. ${option.name}`).join("\n")}\n  /allow <n> or /deny\n`;
    }
    case "approval_resolved":
      return `[approval ${String(data.outcome)}]\n`;
    case "turn_end":
      return `\n[turn ended: ${String(data.stopReason)}]\n`;
    case "status":
      return data.status === "closed" || data.status === "failed" ? `[run ${String(data.status)}]\n` : "";
    case "error":
      return `[error] ${String(data.message ?? "")}\n`;
    default:
      return "";
  }
}

async function resolveUrl(context: AttachCommandContext, explicit: string | undefined): Promise<string> {
  if (explicit) return explicit.replace(/\/+$/u, "");
  const text = await readFile(join(serveStateDir(context.env), "server.json"), "utf8").catch(() => "");
  if (!text) throw new Error("No running `orvlet serve` was found; pass --url.");
  return (JSON.parse(text) as { url: string }).url;
}

export async function runAttachCommand(context: AttachCommandContext): Promise<number> {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  let startNew = false;
  for (let index = 0; index < context.argv.length; index += 1) {
    const arg = context.argv[index]!;
    if (arg === "--help" || arg === "-h") {
      context.stdout.write(ATTACH_USAGE);
      return 0;
    }
    if (arg === "--new") startNew = true;
    else if (arg.startsWith("--")) flags[arg] = context.argv[++index] ?? "";
    else positionals.push(arg);
  }
  try {
    const url = await resolveUrl(context, flags["--url"]);
    const token = flags["--token-file"]
      ? (await readFile(resolve(context.cwd(), flags["--token-file"]), "utf8")).trim()
      : await resolveServeToken(context.env);
    const client = new ServeHttpClient(url, token);
    let runId = positionals[0];
    let grant: string | undefined;
    if (startNew) {
      const prompt = positionals.join(" ").trim();
      if (!prompt) throw new Error("--new needs a prompt.");
      const started = await client.call("POST", `/v1/agents/${encodeURIComponent(flags["--agent"] ?? "default")}/run`, {
        prompt,
        cwd: resolve(context.cwd(), flags["--cwd"] ?? "."),
        ...(flags["--mode"] ? { mode: flags["--mode"] } : {}),
      });
      runId = (started.run as { id: string }).id;
      grant = started.grant as string;
      context.stderr.write(`Started run ${runId}\n`);
    }
    if (!runId) {
      const { runs } = (await client.call("GET", "/v1/runs")) as { runs: Array<{ id: string; status: string; agentId: string; cwd: string }> };
      if (runs.length === 0) context.stdout.write("No runs.\n");
      for (const run of runs) context.stdout.write(`${run.id}  ${run.status.padEnd(8)}  ${run.agentId.padEnd(12)}  ${run.cwd}\n`);
      return 0;
    }
    return await attachTo(context, client, runId, grant);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function attachTo(context: AttachCommandContext, client: ServeHttpClient, runId: string, initialGrant: string | undefined): Promise<number> {
  let grant = initialGrant;
  const controller = new AbortController();
  const pending: string[] = [];
  let inputEnded = false;
  let status = "starting";
  const ensureGrant = async () => {
    grant ??= ((await client.call("POST", `/v1/runs/${runId}/grant`)) as { grant: string }).grant;
    return grant;
  };
  const input = createInterface({ input: context.stdin, terminal: false });
  input.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    void (async () => {
      try {
        if (text === "/quit") return controller.abort();
        if (text === "/cancel") return void (await client.call("POST", `/v1/runs/${runId}/cancel`, {}, await ensureGrant()));
        if (text === "/deny" || text.startsWith("/allow")) {
          const run = (await client.call("GET", `/v1/runs/${runId}`)).run as { pendingApprovals: Array<{ approvalId: string; options: Array<{ optionId: string }> }> };
          const approval = run.pendingApprovals[0];
          if (!approval) return void context.stderr.write("No approval is pending.\n");
          const choice = text === "/deny" ? null : approval.options[Number(text.slice(6).trim()) - 1]?.optionId;
          if (choice === undefined) return void context.stderr.write("Use /allow <number of an option>.\n");
          await client.call("POST", `/v1/runs/${runId}/approvals/${approval.approvalId}`, { optionId: choice }, await ensureGrant());
          return;
        }
        pending.push(text);
        await client.call("POST", `/v1/runs/${runId}/messages`, { text }, await ensureGrant());
        pending.shift();
      } catch (error) {
        context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      }
    })();
  });
  input.once("close", () => {
    inputEnded = true;
    if (status === "idle" || status === "closed" || status === "failed") controller.abort();
  });
  try {
    for await (const event of client.events(runId, controller.signal)) {
      context.stdout.write(render(event));
      if (event.type === "status") status = String(event.data.status);
      if (status === "closed" || status === "failed") break;
      if (inputEnded && pending.length === 0 && status === "idle") break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    controller.abort();
    input.close();
  }
  return status === "failed" ? 1 : 0;
}
