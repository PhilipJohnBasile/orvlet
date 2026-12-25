/**
 * Speaks background-job progress and completions during voice mode (specs/voice-conversation.md,
 * "Background jobs", row 1491). Owns the attempt's previous `backgroundWorks` list and its
 * announced set; the decision itself is the pure `voiceBackgroundJobAnnouncements`. Each spoken
 * announcement is also kept (the last three) with its transcript anchor, so the panel can show it
 * and link it to the job's row.
 */
import { useCallback, useRef, useState } from "react";
import type { BackgroundWorkSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { voiceBackgroundJobAnnouncements, type VoiceBackgroundJobAnnouncement } from "@/lib/voiceBackgroundJobs.js";

/** Announcements the panel keeps on screen. */
export const VOICE_BACKGROUND_JOB_NOTES_MAX = 3;

export interface VoiceBackgroundJobAnnouncer {
  /** One snapshot while voice mode is active; the attempt's first snapshot only seeds state. */
  announce(works: readonly BackgroundWorkSummary[]): void;
  /** The attempt ended: the next attempt starts from no history. */
  reset(): void;
  /** The attempt's most recent announcements, oldest first. */
  notes: readonly VoiceBackgroundJobAnnouncement[];
}

export function useVoiceBackgroundJobAnnouncer(
  say: (text: string) => void,
): VoiceBackgroundJobAnnouncer {
  const previousRef = useRef<readonly BackgroundWorkSummary[] | null>(null);
  const announcedRef = useRef(new Set<string>());
  const [notes, setNotes] = useState<readonly VoiceBackgroundJobAnnouncement[]>([]);
  const announce = useCallback(
    (works: readonly BackgroundWorkSummary[]) => {
      if (previousRef.current === null) {
        previousRef.current = works;
        return;
      }
      const announcements = voiceBackgroundJobAnnouncements(
        previousRef.current,
        works,
        announcedRef.current,
        Date.now(),
      );
      previousRef.current = works;
      for (const announcement of announcements) say(announcement.text);
      if (announcements.length > 0) {
        setNotes((current) => [...current, ...announcements].slice(-VOICE_BACKGROUND_JOB_NOTES_MAX));
      }
    },
    [say],
  );
  const reset = useCallback(() => {
    previousRef.current = null;
    announcedRef.current.clear();
    setNotes((current) => (current.length === 0 ? current : []));
  }, []);
  return { announce, reset, notes };
}
