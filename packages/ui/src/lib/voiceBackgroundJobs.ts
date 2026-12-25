/**
 * Spoken background-job announcements for voice mode (specs/voice-conversation.md, "Background
 * jobs", row 1491). Pure: the snapshot's `backgroundWorks` list owns job state; this module only
 * decides which transitions of that list are spoken, once each, for one voice attempt.
 */
import type { BackgroundWorkSummary } from "@orvlet/shared/orvlet-protocol-v4";

/** A running job is spoken about once it has been running this long. */
export const VOICE_BACKGROUND_JOB_PROGRESS_MS = 60_000;

/** Longest job title read aloud; longer titles are cut, never paraphrased. */
export const VOICE_BACKGROUND_JOB_TITLE_MAX_CHARS = 80;

export type VoiceBackgroundJobAnnouncementKind =
  | "stillRunning"
  | "finished"
  | "failed"
  | "cancelled";

export interface VoiceBackgroundJobAnnouncement {
  workId: string;
  kind: VoiceBackgroundJobAnnouncementKind;
  /** The sentence to speak. */
  text: string;
  /** The transcript row the job belongs to, when the snapshot carries one. */
  anchorRowId: number | null;
}

type TerminalStatus = Exclude<BackgroundWorkSummary["status"], "running">;

const TERMINAL_KIND: Record<TerminalStatus, VoiceBackgroundJobAnnouncementKind> = {
  resultPending: "finished",
  failed: "failed",
  cancelled: "cancelled",
};

const TERMINAL_TEXT: Record<VoiceBackgroundJobAnnouncementKind, (title: string) => string> = {
  stillRunning: (title) => `${title} is still running.`,
  finished: (title) => `${title} finished.`,
  failed: (title) => `${title} failed.`,
  cancelled: (title) => `${title} was cancelled.`,
};

function spokenTitle(work: BackgroundWorkSummary): string {
  const title = work.title.trim().replace(/\s+/gu, " ");
  const fallback = work.kind === "bash" ? "The background command" : "The background job";
  if (!title) return fallback;
  return title.length > VOICE_BACKGROUND_JOB_TITLE_MAX_CHARS
    ? `${title.slice(0, VOICE_BACKGROUND_JOB_TITLE_MAX_CHARS - 1).trimEnd()}…`
    : title;
}

/**
 * The announcements to speak for one snapshot update. `announced` is the attempt's mutable set of
 * `${workId}:${kind}` keys already spoken; new keys are added before returning, so a repeated
 * snapshot announces nothing twice. Only jobs present as `running` in `previous` (or still
 * running in `next` past the progress threshold) are eligible: a job first seen already finished
 * is history, and a job that vanishes without a finished state is never reported as finished.
 */
export function voiceBackgroundJobAnnouncements(
  previous: readonly BackgroundWorkSummary[],
  next: readonly BackgroundWorkSummary[],
  announced: Set<string>,
  nowMs: number,
): VoiceBackgroundJobAnnouncement[] {
  const wasRunning = new Map(
    previous.filter((work) => work.status === "running").map((work) => [work.workId, work]),
  );
  const announcements: VoiceBackgroundJobAnnouncement[] = [];
  const emit = (work: BackgroundWorkSummary, kind: VoiceBackgroundJobAnnouncementKind) => {
    const key = `${work.workId}:${kind}`;
    if (announced.has(key)) return;
    announced.add(key);
    announcements.push({
      workId: work.workId,
      kind,
      text: TERMINAL_TEXT[kind](spokenTitle(work)),
      anchorRowId: work.anchorRowId,
    });
  };
  for (const work of next) {
    if (work.status === "running") {
      // Progress is spoken only for a job this attempt is actually waiting on: it must already
      // have been running in the previous snapshot and past the threshold by its own start time.
      if (
        wasRunning.has(work.workId) &&
        nowMs - work.startedAt >= VOICE_BACKGROUND_JOB_PROGRESS_MS
      ) {
        emit(work, "stillRunning");
      }
      continue;
    }
    if (wasRunning.has(work.workId)) emit(work, TERMINAL_KIND[work.status]);
  }
  return announcements;
}
