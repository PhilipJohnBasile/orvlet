/**
 * Settings → Voice → Voice mode (specs/voice-conversation.md, "Settings → Voice"): approvals by voice
 * and the "Hey Orvlet" wake word, both off by default, with the wake word's current state.
 */
import { useEffect, useState } from "react";
import {
  VOICE_MIC_STATE_IDLE,
  voiceMicStateSchema,
  type VoiceMicState,
  type VoiceWakeWordState,
} from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function wakeWordStateText(state: VoiceWakeWordState, language: string | undefined): string {
  switch (state) {
    case "listening":
      return "Listening";
    case "paused":
      return "Paused while voice is in use, the screen is locked or no window is open";
    case "needsMicrophone":
      return "Needs microphone access (allow it above)";
    case "needsLanguage":
      return `Needs the on-device speech model for ${language ?? "your language"}`;
    case "unavailable":
      return "Not available";
    default:
      return "Off";
  }
}

function useVoiceMicState(): VoiceMicState {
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
  return state;
}

export function VoiceModeRows({
  supported,
  approvals,
  wakeWord,
  language,
  onChange,
}: {
  supported: boolean;
  approvals: boolean;
  wakeWord: boolean;
  language: string | undefined;
  onChange(patch: { voiceConversationApprovals?: boolean; voiceWakeWordEnabled?: boolean }): Promise<void> | void;
}) {
  const mic = useVoiceMicState();
  return (
    <SettingsSubsection
      title="Voice mode"
      description="Talk with a task hands-free: type /voice or press the Voice mode button in the composer. Orvlet listens on this Mac, sends what you said when you pause, and speaks the reply. Only the text of what you said is sent to the model, as with typing."
    >
      <SwitchRow
        label="Let voice answer approvals"
        description="Say “approve” or “deny” for ordinary tool approvals. Full access, high-risk and security-sensitive requests always need the screen."
        checked={approvals}
        disabled={!supported}
        testId="settings-voice-conversation-approvals"
        onChange={(checked) => onChange({ voiceConversationApprovals: checked })}
      />
      <SwitchRow
        label="Wake word “Hey Orvlet”"
        description={`Listens on this Mac while Orvlet is open. Nothing is recorded or sent. ${
          wakeWord ? `Status: ${wakeWordStateText(mic.wakeWord, language)}.` : ""
        }`.trim()}
        checked={wakeWord}
        disabled={!supported}
        testId="settings-voice-wake-word"
        onChange={(checked) => onChange({ voiceWakeWordEnabled: checked })}
      />
    </SettingsSubsection>
  );
}
