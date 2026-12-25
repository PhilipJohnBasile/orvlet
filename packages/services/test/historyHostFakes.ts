// A scripted workspace agent for the Host history services (insights, memory reorganization, Second
// look): saved sessions, their messages, and generateWorkspaceText answered from a queue. Every call
// is recorded so tests can check what was read and what was sent to the model.
export interface FakeSession {
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  sessionKind?: string;
  messages: unknown[];
}

export function userMessage(id: string, text: string, created: number) {
  return { info: { role: "user", messageId: id, time: { created } }, parts: [{ type: "text", text }] };
}

export function assistantMessage(parts: unknown[]) {
  return { info: { role: "assistant", time: { created: 0 } }, parts };
}

export function bash(command: string, status: "completed" | "error", startedAt = 0, completedAt = 0) {
  return { type: "tool", tool: "Bash", state: { status, input: { command }, ...(status === "error" ? { error: "exit 1" } : {}), startedAt, completedAt } };
}

export function createFakeHistoryAgent(sessions: FakeSession[], replies: Array<string | { text: string; toolCalls?: unknown[] }>) {
  const calls = {
    listSessions: [] as unknown[],
    readSession: [] as Array<{ sessionId: string; runtimePolicy?: string }>,
    generate: [] as Array<Record<string, unknown>>,
  };
  let gate: Promise<void> | null = null;
  const agent = {
    calls,
    /** Holds the next model reply until the returned function is called. */
    holdNextReply() {
      let release!: () => void;
      gate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    async listSessions(params: unknown) {
      calls.listSessions.push(params);
      return sessions.map((session) => ({
        sessionId: session.sessionId,
        workspace: { path: "/w" },
        sessionKind: session.sessionKind ?? "interactive",
        title: session.title,
        mode: "default",
        status: "idle",
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      }));
    },
    async readSession(params: { sessionId: string; runtimePolicy?: string }) {
      calls.readSession.push({ sessionId: params.sessionId, ...(params.runtimePolicy ? { runtimePolicy: params.runtimePolicy } : {}) });
      const session = sessions.find((entry) => entry.sessionId === params.sessionId);
      if (!session) throw new Error(`no session ${params.sessionId}`);
      return { session: { sessionKind: session.sessionKind ?? "interactive" }, settings: { model: {} }, messages: session.messages };
    },
    async generateWorkspaceText(params: Record<string, unknown> & { signal?: AbortSignal }) {
      calls.generate.push(params);
      if (gate) {
        const waiting = gate;
        gate = null;
        await new Promise<void>((resolve, reject) => {
          void waiting.then(resolve);
          params.signal?.addEventListener("abort", () => reject(params.signal!.reason ?? new Error("aborted")), { once: true });
        });
      }
      params.signal?.throwIfAborted();
      const next = replies.shift() ?? "{}";
      const reply = typeof next === "string" ? { text: next } : next;
      return {
        text: reply.text,
        selection: params.selection,
        ...(reply.toolCalls ? { toolCalls: reply.toolCalls } : {}),
        usage: { inputTokens: 120, outputTokens: 20 },
      };
    },
  };
  return agent;
}

export const SELECTION = { providerId: "local", modelId: "qwen3-4b" };
