// `orvlet sessions list|peek|logs|attach|stop|respawn|rm [<partial name>]` (specs/background-sessions-manager.md,
// row 2769): the background sessions (runs) of a running `orvlet serve`, managed by a partial name.
// Every action goes through the server's own run methods (runs.list/events/grant/cancel/close/start);
// nothing here mutates run state directly. A partial name that matches several sessions is refused.
import {
  backgroundSessionIsLive,
  filterBackgroundSessions,
  resolveBackgroundSession,
  type BackgroundSessionLike,
  type BackgroundSessionState,
} from "@orvlet/shared";
import { ServeSocketClient, resolveServeSocket, resolveServeToken } from "./serve/api-command.js";

export const SESSIONS_MANAGER_OPS = ["list", "peek", "logs", "attach", "stop", "respawn", "rm"] as const;
export type SessionsManagerOp = (typeof SESSIONS_MANAGER_OPS)[number];

export const SESSIONS_MANAGER_USAGE = `Usage: orvlet sessions list [--filter <text>] [--all] [--socket <path>]
       orvlet sessions <peek|logs|attach|stop|respawn|rm> <partial name> [--socket <path>]
Background sessions of a running \`orvlet serve\`. A partial name is an id or name prefix or a name
fragment; several matches are refused. attach prints the log, then follows new output until the session stops producing it (it ends, fails or goes idle; Ctrl-C detaches and leaves it running).
rm closes the session; closed ones are hidden unless --all.
`;

interface RunView {
  id: string;
  agentId: string;
  cwd: string;
  mode: string;
  environment?: string;
  status: string;
  updatedAt: string;
}
interface EventView {
  seq: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}
export interface ManagedSession extends BackgroundSessionLike {
  run: RunView;
}

export interface SessionsManagerClient {
  call(method: string, params: unknown): Promise<unknown>;
}

export function sessionState(status: string): BackgroundSessionState {
  if (status === "starting" || status === "running" || status === "idle" || status === "failed") return status;
  return "finished";
}

export function sessionName(run: Pick<RunView, "id" | "agentId">): string {
  return `${run.agentId}-${run.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6)}`;
}

async function loadEvents(client: SessionsManagerClient, runId: string, after = 0): Promise<EventView[]> {
  const result = (await client.call("runs.events", { runId, after })) as { events?: EventView[] };
  return result.events ?? [];
}

function firstPrompt(events: readonly EventView[]): string | undefined {
  const event = events.find((entry) => entry.type === "user_message");
  return typeof event?.data.text === "string" ? event.data.text : undefined;
}

export async function loadSessions(client: SessionsManagerClient): Promise<ManagedSession[]> {
  const { runs } = (await client.call("runs.list", {})) as { runs: RunView[] };
  return await Promise.all(
    runs.map(async (run) => {
      const task = firstPrompt(await loadEvents(client, run.id));
      return { id: run.id, name: sessionName(run), ...(task ? { task } : {}), state: sessionState(run.status), run };
    }),
  );
}

/** The agent's words as readable lines: message chunks joined, tool calls and status changes one line each. */
export function renderLog(events: readonly EventView[]): string[] {
  const lines: string[] = [];
  let message = "";
  const flush = () => {
    if (message.trim()) lines.push(`agent: ${message.trim()}`);
    message = "";
  };
  for (const event of events) {
    if (event.type === "agent_message_chunk") {
      message += typeof event.data.text === "string" ? event.data.text : "";
      continue;
    }
    flush();
    if (event.type === "user_message") lines.push(`user: ${String(event.data.text ?? "")}`);
    else if (event.type === "tool_call") lines.push(`tool: ${String(event.data.title ?? event.data.toolCallId ?? "call")}`);
    else if (event.type === "status") lines.push(`status: ${String(event.data.status ?? "")}`);
    else if (event.type === "error") lines.push(`error: ${String(event.data.message ?? "")}`);
  }
  flush();
  return lines;
}

export function peekLines(events: readonly EventView[], count = 5): string[] {
  return renderLog(events).slice(-count);
}

export async function runSessionsManager(
  op: SessionsManagerOp,
  args: readonly string[],
  client: SessionsManagerClient,
  out: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream },
  options: { pollMs?: number } = {},
): Promise<number> {
  const rest = [...args];
  const takeFlag = (name: string): boolean => {
    const i = rest.indexOf(name);
    if (i < 0) return false;
    rest.splice(i, 1);
    return true;
  };
  const all = takeFlag("--all");
  let filter = "";
  const fi = rest.indexOf("--filter");
  if (fi >= 0) {
    filter = rest[fi + 1] ?? "";
    rest.splice(fi, 2);
  }
  const sessions = await loadSessions(client);
  if (op === "list") {
    const shown = filterBackgroundSessions(all ? sessions : sessions.filter((s) => s.run.status !== "closed"), filter);
    if (shown.length === 0) out.stdout.write("No background sessions.\n");
    for (const s of shown) out.stdout.write(`${s.name}\t${s.state}\t${s.id}\t${(s.task ?? "").replace(/\s+/g, " ").slice(0, 80)}\n`);
    return 0;
  }
  const partial = rest.join(" ");
  const resolved = resolveBackgroundSession(sessions, partial);
  if (!resolved.ok) {
    if (resolved.reason === "empty") out.stderr.write(SESSIONS_MANAGER_USAGE);
    else if (resolved.reason === "none") out.stderr.write(`No background session matches "${partial}".\n`);
    else out.stderr.write(`"${partial}" is ambiguous; it matches: ${resolved.matches.map((m) => m.name).join(", ")}. Nothing was changed.\n`);
    return 2;
  }
  const { session } = resolved;
  const runId = session.id;
  const grant = async () => ((await client.call("runs.grant", { runId })) as { grant: string }).grant;
  if (op === "peek") {
    out.stdout.write(`${session.name} [${session.state}]\n${peekLines(await loadEvents(client, runId)).join("\n")}\n`);
  } else if (op === "logs") {
    out.stdout.write(`${renderLog(await loadEvents(client, runId)).join("\n")}\n`);
  } else if (op === "attach") {
    // Print what happened so far, then follow: each poll asks only for events after the last one seen, and the
    // loop ends when the session is no longer live. Attaching never changes the session.
    const seen = await loadEvents(client, runId);
    const first = renderLog(seen);
    if (first.length > 0) out.stdout.write(`${first.join("\n")}\n`);
    let last = seen.at(-1)?.seq ?? 0;
    let state = session.state;
    // An idle run has finished its turn and waits for input: nothing more will be printed, so attach ends there too.
    while (state === "starting" || state === "running") {
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 1000));
      const fresh = await loadEvents(client, runId, last);
      if (fresh.length > 0) {
        last = fresh.at(-1)?.seq ?? last;
        const lines = renderLog(fresh);
        if (lines.length > 0) out.stdout.write(`${lines.join("\n")}\n`);
      }
      const { runs } = (await client.call("runs.list", {})) as { runs: RunView[] };
      const current = runs.find((run) => run.id === runId);
      state = current ? sessionState(current.status) : "finished";
    }
    out.stdout.write(`${session.name} ${state}.\n`);
  } else if (op === "stop") {
    if (!backgroundSessionIsLive(session.state)) {
      out.stderr.write(`${session.name} is already ${session.state}.\n`);
      return 2;
    }
    await client.call("runs.cancel", { runId, grant: await grant() });
    out.stdout.write(`Stopped ${session.name}.\n`);
  } else if (op === "rm") {
    await client.call("runs.close", { runId, grant: await grant() });
    out.stdout.write(`Removed ${session.name} (closed).\n`);
  } else {
    const prompt = session.task;
    if (!prompt) {
      out.stderr.write(`${session.name} has no recorded task text to restart from.\n`);
      return 2;
    }
    if (backgroundSessionIsLive(session.state)) await client.call("runs.close", { runId, grant: await grant() });
    const { run } = (await client.call("runs.start", {
      agentId: session.run.agentId,
      prompt,
      cwd: session.run.cwd,
      mode: session.run.mode,
      ...(session.run.environment ? { environment: session.run.environment } : {}),
    })) as { run: RunView };
    out.stdout.write(`Restarted ${session.name} as ${sessionName(run)} (${run.id}).\n`);
  }
  return 0;
}

/** Entry from `orvlet sessions`: connects to the serve socket and authenticates. */
export async function runSessionsManagerCommand(
  op: SessionsManagerOp,
  argv: readonly string[],
  ctx: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream; env: NodeJS.ProcessEnv },
): Promise<number> {
  const args = [...argv];
  let socketPath: string | undefined;
  const si = args.indexOf("--socket");
  if (si >= 0) {
    socketPath = args[si + 1];
    args.splice(si, 2);
  }
  let client: ServeSocketClient;
  try {
    client = await ServeSocketClient.connect(socketPath ?? (await resolveServeSocket(ctx.env)));
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  try {
    await client.call("auth", { token: await resolveServeToken(ctx.env) });
    return await runSessionsManager(op, args, client, ctx);
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    client.close();
  }
}
