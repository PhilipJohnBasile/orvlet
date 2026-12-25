// Meeting notes in the task pane (specs/meeting-notes.md): `/meeting-notes` asks the pane that shows
// the task; the pane runs one flow — transcribe in Main, upload the transcript, send the message, and
// discard the recording only after the matching task turn successfully writes the notes artifact.
import {
  meetingNotesMessage,
  meetingNotesPath,
  meetingTranscriptFileName,
  type MeetingNotesDiscardResult,
  type MeetingNotesTranscribeResult,
} from "@orvlet/shared";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";

export const MEETING_NOTES_EVENT = "orvlet:meeting-notes";

/** Returns false when no pane showed the task. */
export function requestMeetingNotes(taskId: string): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(MEETING_NOTES_EVENT, { detail: { taskId }, cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const inFlight = new Set<string>();

/**
 * Runs `flow` unless a meeting-notes flow for this task is already running (specs/meeting-notes.md):
 * two panes showing the same task never run it twice.
 */
export async function runMeetingNotesOnce(
  taskId: string,
  flow: () => Promise<MeetingNotesOutcome>,
): Promise<MeetingNotesOutcome> {
  if (inFlight.has(taskId)) return { kind: "failed", message: "Meeting notes are already being made for this task." };
  inFlight.add(taskId);
  try {
    return await flow();
  } finally {
    inFlight.delete(taskId);
  }
}

export type MeetingNotesOutcome =
  | { kind: "cancelled" }
  | { kind: "failed"; message: string }
  | { kind: "sent"; trashed: boolean; warning?: string };

export const MEETING_NOTES_ARTIFACT_TIMEOUT_MS = 9 * 60_000;

export interface MeetingNotesSendResult {
  accepted: boolean;
  /** Largest visible row id before send, used to distinguish this turn from earlier identical prompts. */
  afterRowId: number | null;
}

export interface MeetingNotesArtifactWaitInput {
  afterRowId: number;
  message: string;
  relativePath: string;
  signal: AbortSignal;
}

export async function runMeetingNotes(input: {
  transcribe: () => Promise<MeetingNotesTranscribeResult>;
  /** Ends the flow in Main (which releases the task); `keep` never moves the recording. */
  discard: (recordingId: string, options?: { keep?: boolean }) => Promise<MeetingNotesDiscardResult>;
  upload: (file: { fileName: string; text: string }) => Promise<AttachmentRef | null>;
  send: (text: string, attachments: AttachmentRef[]) => Promise<MeetingNotesSendResult>;
  /** True only when the same completed task turn successfully wrote the expected local artifact. */
  waitForArtifact: (input: MeetingNotesArtifactWaitInput) => Promise<boolean>;
  now?: () => Date;
}): Promise<MeetingNotesOutcome> {
  const result = await input.transcribe();
  if (!result.ok) return "cancelled" in result ? { kind: "cancelled" } : { kind: "failed", message: result.message };
  let attachment: AttachmentRef | null;
  try {
    attachment = await input.upload({ fileName: meetingTranscriptFileName(result.fileName), text: result.transcript });
  } catch (error) {
    attachment = null;
    void error;
  }
  if (!attachment) {
    await input.discard(result.recordingId, { keep: true }).catch(() => undefined);
    return { kind: "failed", message: "The transcript could not be attached; the recording was kept." };
  }
  const date = (input.now ?? (() => new Date()))();
  const message = meetingNotesMessage({
    fileName: result.fileName,
    durationSeconds: result.durationSeconds,
    date,
  });
  const relativePath = meetingNotesPath(result.fileName, date);
  const sent = await input.send(message, [attachment]).catch(() => ({ accepted: false, afterRowId: null }));
  if (!sent.accepted) {
    await input.discard(result.recordingId, { keep: true }).catch(() => undefined);
    return { kind: "failed", message: "The notes could not be started; the recording was kept." };
  }
  if (!result.trashRequested) {
    await input.discard(result.recordingId, { keep: true }).catch(() => undefined);
    return { kind: "sent", trashed: false };
  }
  if (sent.afterRowId === null || !Number.isSafeInteger(sent.afterRowId) || sent.afterRowId < 0) {
    await input.discard(result.recordingId, { keep: true }).catch(() => undefined);
    return {
      kind: "sent",
      trashed: false,
      warning: "The task history was not ready to confirm the saved notes; the recording was kept.",
    };
  }

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => {
      controller.abort();
      resolve(false);
    }, MEETING_NOTES_ARTIFACT_TIMEOUT_MS);
  });
  let artifactReady = false;
  try {
    artifactReady = await Promise.race([
      input.waitForArtifact({
        message,
        relativePath,
        afterRowId: sent.afterRowId,
        signal: controller.signal,
      }),
      timedOut,
    ]);
  } catch {
    artifactReady = false;
  } finally {
    if (timeout) clearTimeout(timeout);
    controller.abort();
  }
  if (!artifactReady) {
    await input.discard(result.recordingId, { keep: true }).catch(() => undefined);
    return {
      kind: "sent",
      trashed: false,
      warning: "The notes were not confirmed saved; the recording was kept.",
    };
  }

  const discarded = await input.discard(result.recordingId).catch(
    (error: unknown): MeetingNotesDiscardResult => ({ ok: false, message: error instanceof Error ? error.message : String(error) }),
  );
  return discarded.ok ? { kind: "sent", trashed: discarded.trashed } : { kind: "sent", trashed: false, warning: discarded.message };
}
