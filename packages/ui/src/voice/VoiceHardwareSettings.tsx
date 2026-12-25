import { useEffect, useRef, useState } from "react";
import type { AppSettings, PersonalVoiceAuthorizationState } from "@orvlet/shared";
import type { IPlatformService } from "@orvlet/shared/platform";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

function authorizationSummary(state: PersonalVoiceAuthorizationState): string {
  switch (state) {
    case "authorized":
      return "Apple Personal Voice access is authorized.";
    case "denied":
      return "Apple Personal Voice access was not granted. Enable Orvlet in System Settings → Privacy & Security → Personal Voice.";
    case "unsupported":
      return "Apple Personal Voice is not available on this Mac.";
    case "notDetermined":
      return "macOS Personal Voice access has not been requested."
  }
}

export function VoiceHardwareSettings({
  settings,
  supported,
  platform,
  onSave,
}: {
  settings: AppSettings | null | undefined;
  supported: boolean;
  platform: IPlatformService;
  onSave: (patch: Partial<AppSettings>) => Promise<void> | void;
}) {
  const [authorizing, setAuthorizing] = useState(false);
  const [authState, setAuthState] = useState<PersonalVoiceAuthorizationState | null>(null);
  const voiceProcessingEnabled = settings?.voiceProcessingEnabled === true;
  const allowPersonalVoice = settings?.readAloudAllowPersonalVoice === true;

  const authRead = useRef(0);
  const savingPersonalVoice = useRef(false);
  useEffect(() => {
    const refresh = async () => {
      if (!platform.getPersonalVoiceAuthorization || savingPersonalVoice.current) return;
      const read = ++authRead.current;
      try {
        const result = await platform.getPersonalVoiceAuthorization();
        if (read === authRead.current) setAuthState(result.ok ? result.authorization : null);
      } catch {
        if (read === authRead.current) setAuthState(null);
      }
    };
    setAuthState(null);
    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      authRead.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [platform]);

  const saveVoiceSetting = async (patch: Partial<AppSettings>) => {
    try {
      await onSave(patch);
      return true;
    } catch {
      toast("Could not save the voice setting.", { variant: "warning" });
      return false;
    }
  };

  const togglePersonalVoice = async (checked: boolean) => {
    if (savingPersonalVoice.current) return;
    savingPersonalVoice.current = true;
    const read = ++authRead.current;
    setAuthorizing(true);
    try {
      if (!(await saveVoiceSetting({ readAloudAllowPersonalVoice: checked })) || !checked || read !== authRead.current) return;
      const status = await platform.getPersonalVoiceAuthorization?.();
      if (read !== authRead.current) return;
      const result = status?.ok && status.authorization !== "notDetermined"
        ? status
        : (await platform.authorizePersonalVoice?.()) ?? status;
      if (!result || read !== authRead.current) return;
      if (result.ok) {
        setAuthState(result.authorization);
        if (result.authorization === "denied") {
          toast("Personal Voice access is off in macOS Privacy & Security.", { variant: "warning" });
        }
      } else {
        toast(result.message, { variant: "warning" });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      savingPersonalVoice.current = false;
      setAuthorizing(false);
    }
  };

  return (
    <SettingsSubsection
      title="Apple hardware audio & voices"
      description="Opt-in macOS hardware acoustic processing and Personal Voice access."
    >
      <SwitchRow
        label="Hardware echo cancellation & voice isolation"
        description="Uses macOS Core Audio beamforming and echo cancellation so speaker Voice Mode runs full-duplex without TTS echo feedback."
        checked={voiceProcessingEnabled}
        disabled={!supported}
        testId="settings-voice-hardware-processing"
        onChange={(checked) => void saveVoiceSetting({ voiceProcessingEnabled: checked })}
      />
      {platform.listEngineVoices ? (
        <div className="space-y-1">
          <SwitchRow
            label="Include Apple Personal Voice"
            description="Includes your macOS Personal Voice in Engine Read aloud voices. Enabling this asks macOS for Personal Voice permission."
            checked={allowPersonalVoice}
            disabled={authorizing}
            testId="settings-voice-personal-voice"
            onChange={(checked) => void togglePersonalVoice(checked)}
          />
          {authState ? (
            <p
              className="px-4 pb-3 text-ui-sm text-foreground-subtle"
              data-testid="settings-voice-personal-voice-status"
            >
              {authorizationSummary(authState)}
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
