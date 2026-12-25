// Read aloud button of a finished assistant turn (specs/task-quick-actions.md §7).
import { useEffect, useState } from "react";
import { PauseIcon, PlayIcon, Volume2Icon } from "lucide-react";
import { MessageAction } from "@/components/ai-elements/message.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useGuardianVoiceOff } from "@/guardian/useGuardianPolicy.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  hasLocalSpeechVoice,
  isReadingAloud,
  pauseReadAloud,
  resumeReadAloud,
  startEngineReadAloud,
  startReadAloud,
  stopReadAloud,
  useReadAloudStatus,
} from "@/v4/readAloud.js";
import { LiveSpectrum } from "@/components/LiveSpectrum.js";
import { KOKORO_ESPEAK_NOTICE, speechRenderer } from "@/v4/engineSpeechSelection.js";

/** Voices arrive asynchronously (`voiceschanged`); a local one may never arrive. */
function useHasLocalVoice(): boolean {
  const [available, setAvailable] = useState(hasLocalSpeechVoice);
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const update = () => setAvailable(hasLocalSpeechVoice());
    update();
    window.speechSynthesis.addEventListener("voiceschanged", update);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", update);
  }, []);
  return available;
}

export function ReadAloudAction({ text, rowId }: { text: string; rowId: number }) {
  const { intl, locale } = useOrvletIntl();
  const key = `row:${rowId}`;
  const status = useReadAloudStatus(key);
  const platform = useOptionalPlatform();
  const settings = useOptionalSettingsSnapshot();
  // The neural voice or an Orvlet Engine voice chosen in Settings → Voice (desktop), else the
  // window's system voice (specs/neural-voice-synthesis.md).
  // Kokoro or a voice profile run by `orvlet speech` (specs/local-speech-routes.md, "Desktop").
  const renderer = speechRenderer(platform, settings, {
    onEspeakFallbackMissing: () => toast(KOKORO_ESPEAK_NOTICE, { variant: "warning" }),
  });
  const hasLocalVoice = useHasLocalVoice();
  const available = renderer ? true : hasLocalVoice;
  // A linked guardian can turn voice off on this Mac (specs/guardian-learner-profiles.md).
  const voiceOff = useGuardianVoiceOff();
  // The turn left the page (another task opened, the row unmounted): stop its speech.
  useEffect(
    () => () => {
      if (isReadingAloud(key)) stopReadAloud();
    },
    [key],
  );
  const labelId = !available
    ? "taskQuickActions.noLocalVoice"
    : status === "speaking"
      ? "taskQuickActions.pauseReading"
      : status === "paused"
        ? "taskQuickActions.resumeReading"
        : "taskQuickActions.readAloud";
  const label = intl.formatMessage({ id: labelId });
  const Icon = status === "speaking" ? PauseIcon : status === "paused" ? PlayIcon : Volume2Icon;
  if (voiceOff) return null;
  return (
    <MessageAction
      aria-label={label}
      label={label}
      tooltip={label}
      disabled={!available || text.trim().length === 0}
      data-testid={`v4-read-aloud-${rowId}`}
      data-read-aloud-status={status ?? "idle"}
      onClick={() => {
        if (status === "speaking") pauseReadAloud();
        else if (status === "paused") resumeReadAloud();
        else if (renderer) {
          startEngineReadAloud(key, text, {
            render: (chunk, speed, signal) => renderer.render(chunk, speed, signal),
            onError: (message) => toast(`Read aloud stopped: ${message}`, { variant: "warning" }),
          });
        } else startReadAloud(key, text, locale ?? "en-US");
      }}
    >
      <Icon className="size-3.5" />
      {status === "speaking" ? <LiveSpectrum className="ml-1" /> : null}
    </MessageAction>
  );
}
