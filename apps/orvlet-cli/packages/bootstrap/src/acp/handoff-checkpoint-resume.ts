// Resuming a session from a handoff checkpoint (specs/agent-handoff-checkpoints.md): the checkpoint
// file is verified, its transcript goes into the local session store when the store does not have
// the session yet, and the answer tells the client what differs in the folder. Nothing runs: the
// client continues with `session/load` and a prompt, like any other resumed session.
import { resolve } from "node:path";
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import {
  handoffCheckpointFile,
  listHandoffCheckpoints,
  readHandoffCheckpoint,
  readWorkspaceFacts,
  type HandoffCheckpoint,
  type HandoffCheckpointSummary,
} from "../app/handoff-checkpoint.js";
import { AcpError, AcpErrorCode } from "./protocol.js";
import { importSessionSnapshot, isLocalRootSessionOf, parseSessionSnapshot } from "./session-snapshot.js";

export interface HandoffResumeResult {
  sessionId: string;
  /** The transcript was written into the local store; false when the store already had the session. */
  imported: boolean;
  savedAt: string;
  /** A turn was running when the checkpoint was written: continue it with a prompt. */
  turnInFlight: boolean;
  messageCount: number;
  /** The store already had the session with fewer messages than the checkpoint holds. */
  localBehind: boolean;
  workspace: {
    /** The folder the checkpoint was written in, when it is not the folder being resumed in. */
    originalCwd?: string;
    checkpointGitHead?: string;
    currentGitHead?: string;
    /** null when either side is not a git folder. */
    gitHeadMatches: boolean | null;
    /** Paths that were changed but uncommitted when the checkpoint was written; their contents are not carried. */
    checkpointUncommittedPaths: string[];
    /**
     * What happened to the checkpoint's uncommitted changes: "applied" when the client asked and the
     * folder was at the same commit and clean, "available" when the checkpoint carries them and the client
     * did not ask, "skipped" with a reason, "none" when the checkpoint had no tracked changes.
     */
    changes: "applied" | "available" | "skipped" | "none";
    changesNote?: string;
  };
}

/** `git apply` of the checkpoint's patch, only onto the same commit with no local changes. */
async function applyCheckpointChanges(cwd: string, checkpoint: HandoffCheckpoint, current: HandoffCheckpoint["workspace"]): Promise<{ changes: "applied" | "skipped"; changesNote?: string }> {
  const { patch, gitHead } = checkpoint.workspace;
  if (patch === undefined) return { changes: "skipped", changesNote: "The checkpoint has no tracked changes to apply." };
  if (!gitHead || gitHead !== current.gitHead) return { changes: "skipped", changesNote: "This folder is not at the commit the checkpoint was written on; check that commit out first." };
  if ((current.uncommittedPaths ?? []).length > 0) return { changes: "skipped", changesNote: "This folder has uncommitted changes; the checkpoint's changes were not applied over them." };
  const input = Buffer.from(patch);
  for (const args of [["apply", "--check", "-"], ["apply", "-"]]) {
    const result = await runHardenedGit(cwd, args, { trust: "internal-write", timeoutMs: 15_000, input });
    if (result.exitCode !== 0 || result.abnormal)
      return { changes: "skipped", changesNote: `git ${args.slice(0, -1).join(" ")} refused the changes: ${result.stderr.trim().slice(0, 300) || "unknown reason"}` };
  }
  return { changes: "applied" };
}

export function listCheckpointsOf(directory: string, cwd: string): Promise<HandoffCheckpointSummary[]> {
  return listHandoffCheckpoints(directory, cwd);
}

export async function resumeFromHandoffCheckpoint(input: {
  store: Pick<SessionStorePort, "getSession" | "messages" | "commitTaskImportBundle" | "saveSessionEntry">;
  directory: string;
  cwd: string;
  source: { sessionId?: string; file?: string };
  /** Apply the checkpoint's uncommitted tracked changes to the folder (off unless asked for). */
  applyWorkspaceChanges?: boolean;
  version: string;
}): Promise<HandoffResumeResult> {
  let checkpoint: HandoffCheckpoint;
  try {
    const file = input.source.file ? resolve(input.source.file) : handoffCheckpointFile(input.directory, input.source.sessionId ?? "");
    checkpoint = await readHandoffCheckpoint(file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AcpError(
      (error as NodeJS.ErrnoException).code === "ENOENT" ? AcpErrorCode.ResourceNotFound : AcpErrorCode.InvalidParams,
      (error as NodeJS.ErrnoException).code === "ENOENT" ? "No handoff checkpoint found." : message,
    );
  }
  const sessionId = checkpoint.snapshot.sessionId;
  const originalCwd = checkpoint.snapshot.cwd;
  // The folder being resumed in is the user's choice; on another machine it is a different path.
  const snapshot = parseSessionSnapshot({ ...checkpoint.snapshot, cwd: input.cwd }, input.cwd);
  const existing = await input.store.getSession(sessionId as SessionId);
  let imported = false;
  let localBehind = false;
  if (existing) {
    if (!isLocalRootSessionOf(existing, input.cwd))
      throw new AcpError(AcpErrorCode.InvalidParams, "The checkpoint's session id is already used by another folder.");
    localBehind = (await input.store.messages({ sessionID: existing.id })).length < snapshot.messages.length;
  } else {
    imported = (await importSessionSnapshot(input.store, snapshot, input.version)).imported;
  }
  const current = await readWorkspaceFacts(input.cwd);
  const recorded = checkpoint.workspace;
  const changes =
    recorded.patch === undefined && !recorded.patchTruncated
      ? { changes: "none" as const }
      : recorded.patchTruncated
        ? { changes: "skipped" as const, changesNote: "The checkpoint's changes were too large to store; copy the folder's changes yourself." }
        : input.applyWorkspaceChanges
          ? await applyCheckpointChanges(input.cwd, checkpoint, current)
          : { changes: "available" as const };
  return {
    sessionId,
    imported,
    savedAt: checkpoint.savedAt,
    turnInFlight: checkpoint.turnInFlight,
    messageCount: snapshot.messages.length,
    localBehind,
    workspace: {
      ...(originalCwd !== input.cwd ? { originalCwd } : {}),
      ...(recorded.gitHead ? { checkpointGitHead: recorded.gitHead } : {}),
      ...(current.gitHead ? { currentGitHead: current.gitHead } : {}),
      gitHeadMatches: recorded.gitHead && current.gitHead ? recorded.gitHead === current.gitHead : null,
      checkpointUncommittedPaths: recorded.uncommittedPaths ?? [],
      ...changes,
    },
  };
}
