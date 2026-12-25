/**
 * The microphone pill (specs/voice-conversation.md, "Microphone indicator"): visible at the top of
 * the window whenever Main has the microphone open, for dictation, voice mode or the wake word. It
 * also routes "Hey Orvlet" from Main to this window's task pane.
 */
import { useEffect, useState } from "react";
import { MicIcon } from "lucide-react";
import { VOICE_MIC_STATE_IDLE, voiceMicStateSchema, type VoiceMicState } from "@orvlet/shared";
import { LiveSpectrum } from "@/components/LiveSpectrum.js";
import { tapMediaStream } from "@/lib/audioSpectrum.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { startVoiceModeFromWake, toggleVoiceModeFromShortcut } from "@/lib/voiceModeRegistry.js";

export function voiceMicLabel(state: VoiceMicState): string | null {
  if (!state.live) return null;
  switch (state.purpose) {
    case "wakeWord":
      return "Listening for “Hey Orvlet”";
    case "conversation":
      return "Voice mode";
    case "dictation":
      return "Dictating";
    default:
      return "Microphone on";
  }
}

export function VoiceMicIndicator() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<VoiceMicState>(VOICE_MIC_STATE_IDLE);

  useEffect(() => {
    if (!platform?.getVoiceMicState || !platform.onVoiceMicState) return;
    let cancelled = false;
    const apply = (next: unknown) => {
      const parsed = voiceMicStateSchema.safeParse(next);
      if (!cancelled && parsed.success) setState(parsed.data);
    };
    const unsubscribe = platform.onVoiceMicState(apply);
    void platform.getVoiceMicState().then(apply, () => undefined);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [platform]);

  useEffect(() => {
    if (!platform?.onVoiceWake) return;
    return platform.onVoiceWake(() => {
      if (!startVoiceModeFromWake()) toast("Open a task to talk with Orvlet.");
    });
  }, [platform]);

  // The system-wide voice mode shortcut (specs/voice-conversation.md): Main brought this window forward.
  useEffect(() => {
    if (!platform?.onVoiceModeToggle) return;
    return platform.onVoiceModeToggle(() => {
      if (!toggleVoiceModeFromShortcut()) toast("Open a task to talk with Orvlet.");
    });
  }, [platform]);

  // While dictating, a second read-only tap of the microphone drives the live spectrum (row 2680).
  const dictating = state.live && state.purpose === "dictation";
  useEffect(() => {
    if (!dictating || !navigator.mediaDevices?.getUserMedia) return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    void navigator.mediaDevices.getUserMedia({ audio: true }).then(
      (stream) => {
        const tap = tapMediaStream(stream);
        if (cancelled || !tap) {
          tap?.stop();
          if (!tap) for (const track of stream.getTracks()) track.stop();
          return;
        }
        stop = tap.stop;
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [dictating]);
  const label = voiceMicLabel(state);
  if (!label) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="voice-mic-indicator"
      data-voice-mic-purpose={state.purpose ?? "none"}
      className="pointer-events-none fixed left-1/2 top-1.5 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface-raised px-2.5 py-0.5 text-ui-sm text-foreground shadow-sm"
    >
      <MicIcon aria-hidden className="size-3.5 text-destructive" />
      <span>{label}</span>
      {dictating ? <LiveSpectrum className="text-foreground-subtle" /> : null}
    </div>
  );
}
