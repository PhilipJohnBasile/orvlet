import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { lstat } from "node:fs/promises";
import {
  appControlReadSessionOperationSchema,
  appControlSessionPageSchema,
  resolveWorkspaceKey,
  type OrvletAppControlResponse,
  type OrvletAppControlRequestParams,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { sharedExtractionWorker } from "../extraction/extractionWorkerClient.js";
import type { ColdTaskMessagesResult } from "./appControlSessionTypes.js";

export interface SessionReadOptions {
  /** Host process configuration only. The wire never carries a path. */
  sessionDbPath?: string;
  authorizeSessionRead?: (
    workspace: OrvletWorkspaceRef,
    callerId: string,
    targetId: string,
  ) => Promise<boolean>;
}

export function hostSessionDbPath(env: NodeJS.ProcessEnv, home = homedir()): string | undefined {
  const path = env.ORVLET_SESSION_DB_PATH ?? env.ORVLET_SESSION_DB ?? "~/.orvlet/cli/db/db.sqlite";
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return isAbsolute(path) ? path : undefined;
}

const unavailable = (): OrvletAppControlResponse => ({
  ok: false,
  code: "unavailable",
  message: "Saved session history is unavailable on this Host.",
});
const refused = (): OrvletAppControlResponse => ({
  ok: false,
  code: "refused",
  message: "This session cannot read that task in this workspace.",
});

export async function handleReadSession(
  { sessionDbPath, authorizeSessionRead }: SessionReadOptions,
  request: Pick<OrvletAppControlRequestParams, "workspace" | "sessionId" | "operation"> & { signal?: AbortSignal },
  signingKey: string,
): Promise<OrvletAppControlResponse> {
  const { sessionId: callerId, signal } = request;
  const workspace = { ...request.workspace };
  const parsed = appControlReadSessionOperationSchema.safeParse(request.operation);
  if (
    !parsed.success ||
    !callerId.trim() ||
    callerId === parsed.data.sessionId ||
    workspace.workspaceKey !== resolveWorkspaceKey(workspace) ||
    (workspace.remoteSessionId && !workspace.workspaceIdentity?.trim())
  )
    return refused();
  if (!sessionDbPath || !isAbsolute(sessionDbPath) || !authorizeSessionRead) return unavailable();
  const { sessionId, cursor, limit } = parsed.data;
  try {
    const allowed = () => authorizeSessionRead(workspace, callerId, sessionId);
    if (signal?.aborted || !(await allowed())) return refused();
    signal?.throwIfAborted();
    if (!(await lstat(sessionDbPath)).isFile()) return unavailable();
    const result = await sharedExtractionWorker().run<ColdTaskMessagesResult>(
      {
        kind: "readSession",
        params: { sessionId, cursor, limit, dbPath: sessionDbPath, workspace },
        scope: { workspace, callerId, signingKey },
      },
      8_000,
      signal,
    );
    if (signal?.aborted || !(await allowed())) return refused();
    signal?.throwIfAborted();
    if (!result.ok) {
      if (result.code === "stale_cursor")
        return {
          ok: false,
          code: "stale_cursor",
          message: "The cursor expired or the saved history changed.",
        };
      return result.code === "unavailable" ? unavailable() : refused();
    }
    const { ok: _ok, ...page } = result;
    if (page.sessionId !== sessionId) return unavailable();
    return {
      ok: true,
      message: "Saved messages in chronological order.",
      sessionPage: appControlSessionPageSchema.parse(page),
    };
  } catch {
    return unavailable();
  }
}
