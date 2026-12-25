// Native session operations of an external agent over ACP (specs/external-agents.md, "Native sessions",
// rows 3101 and 3102): list the agent's own sessions for import, and fork a session with the agent's own
// `session/fork`. Both exist only when the agent announced the capability.
import { AcpAgentConnection, type AcpConnectionStartOptions } from "./acp-connection.js";
import { asRecord } from "./acp-wire.js";
import { ExternalAgentError } from "./errors.js";

export interface AgentNativeSession {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

const MAX_PAGES = 20;
const MAX_SESSIONS = 500;

/** Lists the agent's own sessions for a folder, following the agent's paging. Starts the agent only for this call. */
export async function listAgentSessions(options: AcpConnectionStartOptions, cwd: string): Promise<AgentNativeSession[]> {
  const connection = await AcpAgentConnection.start(options);
  try {
    if (!connection.capabilities.canListSessions) {
      throw new ExternalAgentError("protocol", `${options.title} does not list its sessions over ACP.`);
    }
    const sessions: AgentNativeSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && sessions.length < MAX_SESSIONS; page += 1) {
      const result = asRecord(await connection.request("session/list", { cwd, ...(cursor ? { cursor } : {}) }));
      for (const item of Array.isArray(result.sessions) ? result.sessions : []) {
        const record = asRecord(item);
        if (typeof record.sessionId !== "string") continue;
        sessions.push({
          sessionId: record.sessionId,
          ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
          ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}),
          ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
        });
      }
      cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return sessions.slice(0, MAX_SESSIONS);
  } finally {
    await connection.close();
  }
}
