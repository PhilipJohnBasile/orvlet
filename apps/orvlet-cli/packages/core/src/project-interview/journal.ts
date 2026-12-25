import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

async function canonicalDirectory(path: string): Promise<string> {
  const resolved = resolve(path);
  return realpath(resolved).catch(() => resolved);
}
import type { AgentRuntimeInternal } from "../runtime/internal.js";
import { checkpointSchema, INTERVIEW_ENTRY, type GuardState } from "./state.js";

/** Uses the session owner's atomic identity/branch-checked append, never a separate file store. */
export async function interviewJournal(runtime: AgentRuntimeInternal) {
  const store = runtime.sessionStore;
  if (!store) return undefined;
  if (!store.sessionEntries || !store.appendSessionEntryOnce) throw new Error("Project interview: durable session journal is unavailable.");
  const session = await store.getSession(runtime.sessionId);
  if (!session) throw new Error("Project interview: session identity is unavailable.");
  if ((await canonicalDirectory(runtime.config.workingDirectory ?? runtime.workspaceRoot)) !== (await canonicalDirectory(session.directory)))
    throw new Error("Project interview: runtime directory differs from session workspace identity.");
  const identity = { sessionId: session.id, directory: session.directory,
    workspaceKey: session.workspaceID?.trim() || session.directory,
    branchGeneration: session.revert?.branchGeneration ?? 0 };
  if (identity.branchGeneration !== runtime.branchGeneration) throw new Error("Project interview: stale session branch.");
  const entries = await store.sessionEntries({ sessionID: session.id, type: INTERVIEW_ENTRY });
  const records = entries.map(entry => checkpointSchema.parse(entry.data)).sort((a, b) => a.revision - b.revision);
  for (const [index, record] of records.entries()) {
    if (record.revision !== index + 1 || Object.entries(identity).some(([key, value]) => record[key as keyof typeof identity] !== value))
      throw new Error("Project interview: checkpoint workspace identity or branch changed; recovery requires review.");
  }
  let revision = records.at(-1)?.revision ?? 0;
  return {
    state: records.at(-1)?.state,
    async save(state: GuardState, assertCurrent: () => void) {
      const next = revision + 1;
      const data = checkpointSchema.parse({ version: 1, ...identity, revision: next, state });
      const now = Date.now();
      const saved = await store.appendSessionEntryOnce!({
        entry: { id: `project-interview:${session.id}:${next}`, sessionID: session.id, type: INTERVIEW_ENTRY,
          touchSession: false, time: { created: now, updated: now }, data },
        expectedDirectory: identity.directory, expectedWorkspaceKey: identity.workspaceKey,
        expectedBranchGeneration: identity.branchGeneration,
      }, { assertCurrent: () => {
        assertCurrent();
        if (runtime.branchGeneration !== identity.branchGeneration) throw new Error("Project interview: stale branch checkpoint.");
      } });
      if (!saved) throw new Error("Project interview: checkpoint revision already exists.");
      revision = next;
    },
  };
}
