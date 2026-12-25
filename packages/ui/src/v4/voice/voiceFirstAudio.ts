// Time to first audio of a spoken reply (specs/voice-conversation.md, "Clause-sized fragments and time to first audio"). Pure.

export interface VoiceFirstAudio {
  sinceSendMs: number;
  sinceFirstTextMs: number;
  /** The model was still generating when the first audio started. */
  whileGenerating: boolean;
  text: string;
}

export interface FirstAudioTracker {
  baseline: number | null;
  sentAt?: number;
  firstTextAt?: number;
  firstAudioAt?: number;
}

/** The measurement for the first fragment of a reply that starts to play; undefined for later fragments and other speech. */
export function measureFirstAudio(
  tracker: FirstAudioTracker,
  rows: readonly { kind: string; rowId: number; state?: string }[],
  now: number,
  text: string,
): VoiceFirstAudio | undefined {
  if (tracker.sentAt === undefined || tracker.firstTextAt === undefined || tracker.firstAudioAt !== undefined || tracker.baseline === null) return undefined;
  tracker.firstAudioAt = now;
  const baseline = tracker.baseline;
  const whileGenerating = rows.some((row) => row.kind === "assistantText" && row.rowId > baseline && row.state === "streaming");
  return { sinceSendMs: now - tracker.sentAt, sinceFirstTextMs: now - tracker.firstTextAt, whileGenerating, text: text.slice(0, 80) };
}
