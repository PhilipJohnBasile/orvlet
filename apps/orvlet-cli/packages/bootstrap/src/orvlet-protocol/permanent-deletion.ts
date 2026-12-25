import { createHash } from "node:crypto";
import type { SessionId } from "@orvlet/contracts";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { deactivateSessionRecord, readSessionBusyState } from "./session-residency.js";

export type SessionDeletionBlockedReason = "running" | "in-use" | "not-found";

export interface SessionDeletionArtifactRef {
  sessionId: string;
  artifactId: string;
  referencedBySessionId?: string;
}

export interface SessionDeletionRetainedArtifact extends SessionDeletionArtifactRef {
  fileName: string;
}

export interface SessionDeletionFileEntry {
  kind: "artifact" | "transcript" | "attachment" | "other";
  name: string;
  relativePath: string;
  bytes: number;
}

export interface SessionDeletionSnapshot {
  revision: string;
  sessionIds: string[];
  forks: string[];
  references: SessionDeletionArtifactRef[];
  workspacePath?: string;
  workspaceIdentity?: string;
  foreignRuntime: boolean;
  localRuntimeIds: string[];
  pendingWork: boolean;
  deleting: boolean;
  completed: boolean;
}

export interface SessionDeletionStorePort {
  inspectSessionDeletions(
    targets: readonly { sessionId: SessionId; scanArtifactReferences: boolean }[],
  ): Promise<SessionDeletionSnapshot[]>;
  beginSessionDeletion(
    sessionId: SessionId,
    expectedRevision: string,
    operationId: string,
    retainedArtifacts: readonly { sessionId: SessionId; artifactId: string }[],
    options: { scanArtifactReferences: boolean },
  ): Promise<void>;
  completeSessionDeletion(sessionId: SessionId): Promise<void>;
}

export interface SessionDataFilesPort {
  listSessionFiles(sessionId: string): Promise<SessionDeletionFileEntry[]>;
  removeSession(sessionId: string, retainedArtifactIds: readonly string[]): Promise<void>;
}

export interface SessionDeletionHost {
  store: SessionDeletionStorePort;
  files: SessionDataFilesPort;
  busy(sessionId: string): boolean;
  loaded?(sessionId: string): boolean;
  release(sessionId: string): Promise<void>;
  forget(sessionId: string): void;
}

export interface SessionDeletionParams {
  sessionId: string;
  workspace: Pick<OrvletWorkspaceRef, "workspacePath" | "workspaceIdentity">;
}

export interface SessionDeletionExecuteParams extends SessionDeletionParams {
  revision: string;
  operationId: string;
}

export interface SessionDeletionPreview {
  sessionId: string;
  revision: string;
  sessionIds: string[];
  forks: string[];
  retainedArtifacts: SessionDeletionRetainedArtifact[];
  deletedFiles: number;
  reclaimableBytes: number;
  blockedReason?: SessionDeletionBlockedReason;
  incomplete: boolean;
  completed: boolean;
}

export interface SessionDeletionBatchItemOutcome {
  preview?: SessionDeletionPreview;
  error?: { code: string };
}

export interface SessionDeletionBatchPreview {
  reclaimableBytes: number;
  protectedRunningIds: string[];
  sharedArtifactCount: number;
  results: SessionDeletionBatchItemOutcome[];
}

export interface SessionDeletionResult {
  sessionId: string;
  sessionIds: string[];
  retainedArtifacts: number;
  reclaimedBytes: number;
  status: "deleted" | "blocked" | "incomplete";
  reason?: string;
}

type ScopedFile = SessionDeletionFileEntry & { sessionId: string };

type InspectOutcome =
  | {
      snapshot: SessionDeletionSnapshot;
      preview: SessionDeletionPreview;
      files: ScopedFile[];
      scan: boolean;
    }
  | { error: unknown };

function canonicalWorkspaceIdentity(value: string | undefined): string {
  return value?.trim() || "";
}

function isRetainedFile(
  file: ScopedFile,
  retainedArtifacts: readonly SessionDeletionRetainedArtifact[],
): boolean {
  if (file.kind !== "artifact") return false;
  return retainedArtifacts.some(
    (ref) => ref.sessionId === file.sessionId && ref.fileName === file.name,
  );
}

function buildPreview(
  host: SessionDeletionHost,
  params: SessionDeletionParams,
  snapshot: SessionDeletionSnapshot,
  files: ScopedFile[],
): SessionDeletionPreview {
  const retainedArtifacts: SessionDeletionRetainedArtifact[] = snapshot.references.flatMap((ref) => {
    const matched = files.filter(
      (file) =>
        file.sessionId === ref.sessionId &&
        file.kind === "artifact" &&
        file.name.includes(ref.artifactId),
    );
    return matched.length > 0
      ? matched.map((file) => ({ ...ref, fileName: file.name }))
      : [{ ...ref, fileName: ref.artifactId }];
  });

  const blockedReason: SessionDeletionBlockedReason | undefined =
    snapshot.foreignRuntime || snapshot.localRuntimeIds.some((id) => host.loaded?.(id) === false)
      ? "in-use"
      : snapshot.pendingWork || snapshot.sessionIds.some((id) => host.busy(id))
        ? "running"
        : snapshot.sessionIds.length === 0
          ? "not-found"
          : undefined;

  const deletableFiles = files.filter((file) => !isRetainedFile(file, retainedArtifacts));
  const reclaimableBytes = blockedReason
    ? 0
    : deletableFiles.reduce((sum, file) => sum + Math.max(0, file.bytes), 0);

  return {
    sessionId: params.sessionId,
    revision: createHash("sha256")
      .update(
        JSON.stringify([
          snapshot.revision,
          files.map((file) => [file.relativePath, file.bytes]),
          retainedArtifacts.map((ref) => [ref.sessionId, ref.artifactId, ref.fileName]),
          blockedReason ?? null,
        ]),
      )
      .digest("hex"),
    sessionIds: [...snapshot.sessionIds],
    forks: [...snapshot.forks],
    retainedArtifacts,
    deletedFiles: deletableFiles.length,
    reclaimableBytes,
    ...(blockedReason ? { blockedReason } : {}),
    incomplete: snapshot.deleting,
    completed: snapshot.completed,
  };
}

/**
 * Inspects a batch of session roots in up to two store rounds: round 0 fetches owned trees without
 * expensive reference scans, then round 1 scans cross-fork artifact references only for roots that
 * actually own artifact files on disk.
 */
async function inspectMany(
  host: SessionDeletionHost,
  items: readonly SessionDeletionParams[],
): Promise<InspectOutcome[]> {
  const listed = new Map<string, Promise<SessionDeletionFileEntry[]>>();
  const filesOf = (sessionId: string): Promise<SessionDeletionFileEntry[]> => {
    let pending = listed.get(sessionId);
    if (!pending) {
      pending = host.files.listSessionFiles(sessionId);
      pending.catch(() => undefined);
      listed.set(sessionId, pending);
    }
    return pending;
  };

  const outcomes: InspectOutcome[] = [];
  const scan = items.map(() => false);
  let pendingIndexes = items.map((_, index) => index);

  for (let round = 0; pendingIndexes.length > 0; round += 1) {
    const target = (index: number) => ({
      sessionId: items[index]!.sessionId as SessionId,
      scanArtifactReferences: scan[index]!,
    });
    let snapshots: Array<SessionDeletionSnapshot | { error: unknown }>;
    try {
      snapshots = await host.store.inspectSessionDeletions(pendingIndexes.map(target));
    } catch (batchError) {
      if (pendingIndexes.length === 1) {
        snapshots = [{ error: batchError }];
      } else {
        snapshots = [];
        for (const index of pendingIndexes) {
          snapshots.push(
            await host.store.inspectSessionDeletions([target(index)]).then(
              ([snapshot]) => snapshot!,
              (error: unknown) => ({ error }),
            ),
          );
        }
      }
    }

    const nextRound: number[] = [];
    for (const [position, index] of pendingIndexes.entries()) {
      const params = items[index]!;
      const entry = snapshots[position]!;
      if ("error" in entry) {
        outcomes[index] = { error: entry.error };
        continue;
      }
      const snapshot = entry;
      try {
        if (
          snapshot.workspacePath &&
          (snapshot.workspacePath !== params.workspace.workspacePath ||
            canonicalWorkspaceIdentity(snapshot.workspaceIdentity) !==
              canonicalWorkspaceIdentity(params.workspace.workspaceIdentity))
        ) {
          throw new Error("session-data.identity-mismatch");
        }
        const files: ScopedFile[] = [];
        for (const ownedSessionId of snapshot.sessionIds) {
          for (const file of await filesOf(ownedSessionId)) {
            files.push({ ...file, sessionId: ownedSessionId });
          }
        }
        if (round === 0 && files.some((file) => file.kind === "artifact")) {
          scan[index] = true;
          nextRound.push(index);
          continue;
        }
        outcomes[index] = {
          snapshot,
          preview: buildPreview(host, params, snapshot, files),
          files,
          scan: scan[index]!,
        };
      } catch (error) {
        outcomes[index] = { error };
      }
    }
    pendingIndexes = nextRound;
  }

  return outcomes;
}

async function inspectOne(host: SessionDeletionHost, params: SessionDeletionParams) {
  const outcome = (await inspectMany(host, [params]))[0]!;
  if ("error" in outcome) throw outcome.error;
  return outcome;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code || "session-data.unavailable";
  }
  return (error instanceof Error && error.message) || "session-data.unavailable";
}

export async function previewSessionDeletion(
  host: SessionDeletionHost,
  params: SessionDeletionParams,
): Promise<SessionDeletionPreview> {
  return (await inspectOne(host, params)).preview;
}

/**
 * Previews a batch of candidate deletions and aggregates deduplicated reclaimable bytes,
 * running/in-use protected session IDs, and unique shared artifacts retained for surviving forks.
 */
export async function previewSessionDeletionBatch(
  host: SessionDeletionHost,
  items: readonly SessionDeletionParams[],
): Promise<SessionDeletionBatchPreview> {
  const outcomes = await inspectMany(host, items);
  const seenDeletablePaths = new Set<string>();
  const protectedRunning = new Set<string>();
  const sharedArtifacts = new Set<string>();
  let reclaimableBytes = 0;

  const results: SessionDeletionBatchItemOutcome[] = outcomes.map((outcome) => {
    if ("error" in outcome) {
      return { error: { code: extractErrorCode(outcome.error) } };
    }
    const { preview, files } = outcome;
    if (preview.blockedReason === "running" || preview.blockedReason === "in-use") {
      protectedRunning.add(preview.sessionId);
    } else if (!preview.blockedReason) {
      for (const file of files) {
        if (isRetainedFile(file, preview.retainedArtifacts)) continue;
        const pathKey = `${file.sessionId}\0${file.relativePath}`;
        if (seenDeletablePaths.has(pathKey)) continue;
        seenDeletablePaths.add(pathKey);
        reclaimableBytes += Math.max(0, file.bytes);
      }
    }
    for (const ref of preview.retainedArtifacts) {
      sharedArtifacts.add(`${ref.sessionId}\0${ref.artifactId}`);
    }
    return { preview };
  });

  return {
    reclaimableBytes,
    protectedRunningIds: [...protectedRunning].sort(),
    sharedArtifactCount: sharedArtifacts.size,
    results,
  };
}

/**
 * Executes two-phase fork-safe permanent deletion:
 * 1. Re-inspects live tree, checks workspace identity, revision match, and busy state.
 * 2. Phase 1 (`beginSessionDeletion`): commits durable deletion barrier + retained artifact list.
 * 3. Releases resident runtimes and removes only unreferenced files (preserving fork-shared artifacts).
 * 4. Phase 2 (`completeSessionDeletion`): finalizes deletion and forgets index entries.
 */
export async function executeSessionDeletion(
  host: SessionDeletionHost,
  params: SessionDeletionExecuteParams,
): Promise<SessionDeletionResult> {
  const { snapshot, preview, scan } = await inspectOne(host, params);
  const baseResult = {
    sessionId: params.sessionId,
    sessionIds: preview.sessionIds,
    retainedArtifacts: preview.retainedArtifacts.length,
  };
  if (snapshot.completed) {
    return { ...baseResult, reclaimedBytes: 0, status: "deleted" };
  }
  if (preview.blockedReason) {
    return { ...baseResult, reclaimedBytes: 0, status: "blocked", reason: preview.blockedReason };
  }
  if (!snapshot.deleting && preview.revision !== params.revision) {
    return { ...baseResult, reclaimedBytes: 0, status: "blocked", reason: "changed" };
  }
  // Synchronous re-check right before durable Phase 1 admission to close the await window.
  if (snapshot.sessionIds.some((id) => host.busy(id))) {
    return { ...baseResult, reclaimedBytes: 0, status: "blocked", reason: "running" };
  }

  let admitted = snapshot.deleting;
  try {
    await host.store.beginSessionDeletion(
      params.sessionId as SessionId,
      snapshot.revision,
      params.operationId,
      preview.retainedArtifacts.map((ref) => ({
        sessionId: ref.sessionId as SessionId,
        artifactId: ref.artifactId,
      })),
      { scanArtifactReferences: scan },
    );
    admitted = true;
    for (const ownedSessionId of snapshot.sessionIds) {
      await host.release(ownedSessionId);
    }
    for (const ownedSessionId of snapshot.sessionIds) {
      const retainedForSession = preview.retainedArtifacts
        .filter((ref) => ref.sessionId === ownedSessionId)
        .map((ref) => ref.artifactId);
      await host.files.removeSession(ownedSessionId, retainedForSession);
    }
    await host.store.completeSessionDeletion(params.sessionId as SessionId);
    for (const ownedSessionId of snapshot.sessionIds) {
      host.forget(ownedSessionId);
    }
    return { ...baseResult, reclaimedBytes: preview.reclaimableBytes, status: "deleted" };
  } catch (error) {
    return {
      ...baseResult,
      reclaimedBytes: 0,
      status: admitted ? "incomplete" : "blocked",
      reason: extractErrorCode(error),
    };
  }
}

/** Wires a SessionDeletionHost onto a live OrvletProtocolAgentServerContext. */
export function createSessionDeletionHost(
  context: OrvletProtocolAgentServerContext,
  ports: {
    store: SessionDeletionStorePort;
    files: SessionDataFilesPort;
    forget?: (sessionId: string) => void;
  },
): SessionDeletionHost {
  return {
    store: ports.store,
    files: ports.files,
    loaded: (sessionId) => context.sessions.has(sessionId),
    busy: (sessionId) => readSessionBusyState(context, sessionId) === "busy",
    release: (sessionId) => deactivateSessionRecord(context, sessionId),
    forget: (sessionId) => {
      ports.forget?.(sessionId);
      context.v4Gateway?.disposeSession(sessionId);
    },
  };
}
