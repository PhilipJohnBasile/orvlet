// Lists an external ACP agent's own sessions for a project (specs/external-agents.md, "Native sessions", row 3101). The Host starts
// the agent only to ask `session/list { cwd }` (paged) when it announced `sessionCapabilities.list`; nothing is sent to a model and
// nothing is stored from the answer except the import registry below. A task imported from a native session is remembered per agent,
// native id and project, so importing it again opens the same task instead of making a second one.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { z } from "zod";

export interface AgentNativeSession {
  sessionId: string;
  /** The agent's own title; never written over a title the user set. */
  title?: string;
  updatedAt?: string;
  cwd?: string;
  /** The task already imported from this session, when there is one. */
  importedTaskId?: string;
}

const MAX_SESSIONS = 200;
const MAX_PAGES = 10;
const LIST_TIMEOUT_MS = 20_000;

function requestOnce(child: ReturnType<typeof spawn>, pending: Map<number, (message: { result?: unknown; error?: unknown }) => void>, state: { next: number }, method: string, params: unknown): Promise<{ result?: unknown; error?: unknown }> {
  return new Promise((resolve, reject) => {
    const id = state.next++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("The agent did not answer in time.")); }, LIST_TIMEOUT_MS);
    timer.unref?.();
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

/** Asks the agent for its sessions in `cwd`. Refuses an agent that did not announce `sessionCapabilities.list`. */
export async function listNativeAgentSessions(launch: { title: string; command: string; args: readonly string[]; env: Record<string, string> }, cwd: string): Promise<AgentNativeSession[]> {
  const child = spawn(launch.command, [...launch.args], { env: launch.env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
  const state = { next: 1 };
  let buffered = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
      const line = buffered.slice(0, at).trim();
      buffered = buffered.slice(at + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line) as { id?: number; method?: string; result?: unknown; error?: unknown };
        if (typeof message.id === "number" && !message.method) { pending.get(message.id)?.(message); pending.delete(message.id); }
        else if (message.method && typeof message.id === "number") child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported while listing sessions." } })}\n`);
      } catch { /* not JSON: ignored */ }
    }
  });
  child.on("exit", () => { for (const waiter of pending.values()) waiter({ error: { message: "The agent stopped." } }); pending.clear(); });
  try {
    const init = await requestOnce(child, pending, state, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "orvlet", version: "settings" } });
    if (init.error !== undefined) throw new Error("The agent did not start.");
    const capabilities = ((init.result as { agentCapabilities?: { sessionCapabilities?: { list?: unknown } } } | null)?.agentCapabilities?.sessionCapabilities) ?? {};
    if (capabilities.list === undefined) throw new Error(`${launch.title} does not offer a list of its own sessions.`);
    const sessions: AgentNativeSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && sessions.length < MAX_SESSIONS; page += 1) {
      const answer = await requestOnce(child, pending, state, "session/list", { cwd, ...(cursor ? { cursor } : {}) });
      if (answer.error !== undefined) throw new Error(`${launch.title} could not list its sessions.`);
      const result = (answer.result ?? {}) as { sessions?: unknown; nextCursor?: unknown };
      for (const raw of Array.isArray(result.sessions) ? result.sessions : []) {
        const item = (raw ?? {}) as Record<string, unknown>;
        if (typeof item.sessionId !== "string" || !item.sessionId) continue; // a malformed entry is skipped, not fatal
        sessions.push({
          sessionId: item.sessionId,
          ...(typeof item.title === "string" && item.title.trim() ? { title: item.title.trim().slice(0, 200) } : {}),
          ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}),
          ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
        });
        if (sessions.length >= MAX_SESSIONS) break;
      }
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return sessions;
  } finally {
    child.kill("SIGTERM");
  }
}

const importsFileSchema = z.object({
  version: z.literal(1),
  imports: z.array(z.object({ agentId: z.string(), nativeSessionId: z.string(), workspacePath: z.string(), taskId: z.string(), importedAt: z.number() })).max(2000),
});
type ImportRecord = z.infer<typeof importsFileSchema>["imports"][number];

/** The Host's memory of which task was imported from which native session (one file beside external-agents.json). */
export function createNativeImportRegistry(path: () => string) {
  const read = async (): Promise<ImportRecord[]> => {
    try { return importsFileSchema.parse(JSON.parse(await readFile(path(), "utf8"))).imports; } catch { return []; }
  };
  return {
    async find(agentId: string, nativeSessionId: string, workspacePath: string): Promise<string | undefined> {
      return (await read()).find((entry) => entry.agentId === agentId && entry.nativeSessionId === nativeSessionId && entry.workspacePath === workspacePath)?.taskId;
    },
    async record(entry: Omit<ImportRecord, "importedAt">, now: number): Promise<void> {
      await withFileLock(path(), async () => {
        const existing = (await read()).filter((item) => !(item.agentId === entry.agentId && item.nativeSessionId === entry.nativeSessionId && item.workspacePath === entry.workspacePath));
        await atomicWritePrivateTextFile(path(), `${JSON.stringify({ version: 1, imports: [...existing, { ...entry, importedAt: now }].slice(-2000) }, null, 2)}\n`);
      });
    },
  };
}
