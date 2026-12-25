/**
 * Browser recording lifetime when its thread goes away (row 3212, specs/task-history-deletion.md).
 * Pure decision logic so the rule is testable without Electron: a deleted thread takes its
 * recordings with it — a running recording is aborted, a finished result loses its result-TTL
 * grace, and the video artifact is removed right away instead of at expiry.
 */
export interface ForgettableRecording {
  /** The task (thread) this recording was made inside, or undefined when no thread owns it. */
  ownerTaskId?: string;
  running: boolean;
  artifactPath?: string;
}

export interface RecordingPurgeHooks {
  /** Abort the underlying capture of a running recording. */
  abortRunning: (recording: ForgettableRecording) => void;
  /** Drop the manager's entry (and disarm its result-TTL cleanup timer). */
  forgetEntry: (recording: ForgettableRecording) => void;
  /** Remove the video artifact; failures are swallowed the way TTL expiry swallows them. */
  removeArtifact: (path: string) => void;
}

/**
 * Applies the deletion rule to every recording owned by `deletedTaskIds` and reports how many
 * were purged. Recordings owned by nobody or by another task are untouched: deleting one thread
 * never disturbs another thread's browser work.
 */
export function purgeTaskRecordings(
  recordings: readonly ForgettableRecording[],
  deletedTaskIds: ReadonlySet<string>,
  hooks: RecordingPurgeHooks,
): number {
  let purged = 0;
  for (const recording of recordings) {
    if (recording.ownerTaskId === undefined || !deletedTaskIds.has(recording.ownerTaskId)) continue;
    if (recording.running) hooks.abortRunning(recording);
    hooks.forgetEntry(recording);
    if (recording.artifactPath) hooks.removeArtifact(recording.artifactPath);
    purged += 1;
  }
  return purged;
}
