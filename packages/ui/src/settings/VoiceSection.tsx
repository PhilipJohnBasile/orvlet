import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_GLOBAL_DICTATION_SHORTCUT,
  DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT,
  defaultAppshotShortcut,
  defaultQuickEntryShortcut,
  formatQuickEntryShortcut,
  isLocalSpeechDictationEngine,
  VOICE_LANGUAGE_SYSTEM,
  type AppSettings,
  type VoiceDictationEngine,
  type VoiceLanguageOption,
  type VoicePermissionKind,
  type VoiceStatus,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { VoiceModeRows } from "@/settings/VoiceModeRows.js";
import { LocalSpeechSubsections } from "@/settings/LocalSpeechRows.js";
import { VoiceReadAloudSubsection, resolveReadAloudVoiceSource } from "@/settings/VoiceReadAloudSubsection.js";
import { useVoiceProfiles } from "@/settings/VoiceProfilesSubsection.js";
import { useDesignedVoices } from "@/settings/DesignedVoicesSubsection.js";
import { SpeakerIdentificationSubsection } from "@/settings/SpeakerIdentificationRows.js";
import { VoiceDictationSection } from "@/settings/VoiceDictationSection.js";
import { VoicePermissionsSubsection } from "@/settings/VoicePermissionsSubsection.js";
import { VoiceRecordingsSubsection } from "@/settings/VoiceRecordingsRow.js";
import { GlobalShortcutSettingRows } from "@/settings/GlobalShortcutSettingRows.js";
import { useVoiceSettingsExtras } from "@/settings/useVoiceSettingsExtras.js";
import { SipCallSettingsGroup } from "@/settings/SipCallSettingsGroup.js";
import { VoiceHardwareSettings } from "@/voice/VoiceHardwareSettings.js";
export { voiceLanguageLabel } from "@/settings/VoiceDictationSection.js";

/**
 * Settings → Voice (specs/voice-input.md): dictation language and its on-device availability,
 * punctuation, the transcription engine, the microphone (and, before macOS 26, speech recognition)
 * permission with the only prompt outside the mic button, the dictation shortcuts, and the Read
 * aloud voice (specs/task-quick-actions.md §7), the microphone choice, the dictation dictionary,
 * filler-word removal and the recent dictations (specs/voice-input.md, "Microphone, dictionary and
 * recent dictations"), the voice mode shortcuts (specs/voice-conversation.md) and speaker
 * identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
 */

export function VoiceSection() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const effective = useEffectiveShortcutBindings();
  const language = settings?.voiceLanguage ?? VOICE_LANGUAGE_SYSTEM;
  const punctuation = settings?.voiceInsertPunctuation !== false;
  const dictationEngine: VoiceDictationEngine =
    settings?.voiceDictationEngine === "orvletEngine" ||
    settings?.voiceDictationEngine === "localWhisper" ||
    isLocalSpeechDictationEngine(settings?.voiceDictationEngine)
      ? settings.voiceDictationEngine
      : "onDevice";
  const voiceProfiles = useVoiceProfiles();
  const designedVoices = useDesignedVoices();
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [languages, setLanguages] = useState<VoiceLanguageOption[]>([]);
  const [installing, setInstalling] = useState(false);
  const voiceModeShortcutEnabled = settings?.voiceModeGlobalShortcutEnabled === true;
  const { devices, devicesMessage, recent, voiceModeShortcut, clearRecent } =
    useVoiceSettingsExtras(platform, `${voiceModeShortcutEnabled}:${settings?.voiceModeGlobalShortcut ?? ""}`);

  const refresh = useCallback(async () => {
    if (!platform?.getVoiceStatus) return;
    try {
      setStatus(await platform.getVoiceStatus(language));
    } catch (error) {
      logger.warn("[voice] status failed", error);
    }
  }, [language, platform]);

  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  useEffect(() => {
    if (!platform?.listVoiceLanguages) return;
    let alive = true;
    void platform
      .listVoiceLanguages()
      .then((result) => {
        if (alive) setLanguages(result);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [platform]);

  const options = useMemo(() => {
    const list = [...languages];
    if (language !== VOICE_LANGUAGE_SYSTEM && !list.some((entry) => entry.id === language)) {
      list.unshift({ id: language, installed: false });
    }
    return list;
  }, [language, languages]);

  const save = async (patch: Partial<AppSettings>) => {
    try {
      await update(patch);
    } catch (error) {
      logger.warn("[voice] settings update failed", error);
      toast("Could not save the voice setting.", { variant: "warning" });
    }
  };

  const requestPermission = async (kind: VoicePermissionKind) => {
    try {
      const next = await platform?.requestVoicePermission?.(kind);
      if (next) setStatus(next);
    } catch (error) {
      logger.warn("[voice] permission request failed", error);
    }
  };

  const readGlobalDictationStatus = useCallback(
    () => platform?.getGlobalDictationShortcutStatus?.() ?? Promise.resolve(null),
    [platform],
  );
  const sharedShortcutConflicts = useMemo(() => {
    const shortcuts: Array<{ accelerator: string; name: string }> = [];
    if (settings?.quickEntryEnabled === true) {
      shortcuts.push({
        accelerator: settings.quickEntryShortcut ?? defaultQuickEntryShortcut(),
        name: "Quick Entry",
      });
    }
    if (settings?.appshotEnabled === true) {
      shortcuts.push({
        accelerator: settings.appshotShortcut ?? defaultAppshotShortcut(),
        name: "Window capture",
      });
    }
    return shortcuts;
  }, [
    settings?.appshotEnabled,
    settings?.appshotShortcut,
    settings?.quickEntryEnabled,
    settings?.quickEntryShortcut,
  ]);

  const install = async () => {
    if (!platform?.installVoiceLanguage) return;
    setInstalling(true);
    try {
      const result = await platform.installVoiceLanguage(status?.language?.resolved ?? language);
      if (!result.ok) toast(result.message, { variant: "warning" });
    } finally {
      setInstalling(false);
      await refresh();
    }
  };

  const readAloudSource = resolveReadAloudVoiceSource(settings?.readAloudVoiceSource);
  const localRoutes = Boolean(platform?.synthesizeLocalSpeech);

  if (!platform?.getVoiceStatus) {
    return (
      <p className="text-ui-base text-foreground-subtle">
        Voice input is available in the desktop app.
      </p>
    );
  }
  if (!status) {
    return <p className="text-ui-base text-foreground-subtle">Checking voice input…</p>;
  }
  const toggleKeys =
    (effective.toggleDictation ?? [])
      .map((binding) => formatShortcutBindingLabel(binding))
      .join(", ") || "Not set";
  const holdKeys =
    (effective.pushToTalkDictation ?? [])
      .map((binding) => formatShortcutBindingLabel(binding))
      .join(", ") || "Not set";
  const voiceModeKeys =
    (effective.toggleVoiceMode ?? [])
      .map((binding) => formatShortcutBindingLabel(binding))
      .join(", ") || "Not set";
  const voiceModeAccelerator = settings?.voiceModeGlobalShortcut ?? DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT;
  const globalDictationAccelerator = settings?.globalDictationShortcut ?? DEFAULT_GLOBAL_DICTATION_SHORTCUT;
  return (
    <div className="space-y-8" data-testid="settings-voice">
      <VoiceDictationSection
        status={status}
        language={language}
        options={options}
        installing={installing}
        onInstall={install}
        punctuation={punctuation}
        removeFillerWords={settings?.voiceRemoveFillerWords !== false}
        holdToDictate={settings?.voiceHoldToDictate === true}
        dictationEngine={dictationEngine}
        {...(settings?.voiceWhisperModelPath ? { whisperModelPath: settings.voiceWhisperModelPath } : {})}
        {...(settings?.voiceSileroVadModelPath ? { vadModelPath: settings.voiceSileroVadModelPath } : {})}
        selectedMicrophone={settings?.selectedMicrophone ?? ""}
        devices={devices}
        devicesMessage={devicesMessage}
        vocabulary={settings?.voiceCustomVocabulary ?? []}
        onSave={save}
        canSelectEngine={Boolean(platform.listEngineVoices)}
        canSelectMicrophone={Boolean(platform.listVoiceInputDevices)}
      />

      {platform.getVoiceRecentDictations ? (
        <VoiceRecordingsSubsection recordings={recent} onClear={clearRecent} />
      ) : null}

      {status.supported ? (
        <VoicePermissionsSubsection
          status={status}
          platform={platform}
          onRequestPermission={requestPermission}
        />
      ) : null}

      {platform.listEngineVoices ? (
        <VoiceReadAloudSubsection
          readAloudSource={readAloudSource}
          localRoutes={localRoutes}
          hasNeuralStatus={Boolean(platform.getNeuralSpeechStatus)}
          settings={settings}
          profiles={voiceProfiles.profiles}
          designedVoices={designedVoices.voices}
          save={save}
        />
      ) : null}

      {localRoutes ? (
        <LocalSpeechSubsections
          settings={settings ?? {}}
          voiceProfiles={voiceProfiles}
          chosenProfileId={readAloudSource === "voiceProfile" ? settings?.readAloudVoiceProfileId : undefined}
          designedVoices={designedVoices}
          chosenDesignedVoiceId={readAloudSource === "designedVoice" ? settings?.readAloudDesignedVoiceId : undefined}
          save={save}
        />
      ) : null}

      <SpeakerIdentificationSubsection />

      {platform.startVoiceConversation ? (
        <VoiceModeRows
          supported={status.supported}
          approvals={settings?.voiceConversationApprovals === true}
          wakeWord={settings?.voiceWakeWordEnabled === true}
          language={status.language?.resolved ?? status.language?.requested}
          onChange={(patch) => save(patch)}
        />
      ) : null}

      <VoiceHardwareSettings settings={settings} supported={status.supported} platform={platform} onSave={update} />

      <SettingsSubsection
        title="Shortcuts"
        description="Esc cancels dictation and removes its text. Change the keys in Settings → Shortcuts."
      >
        <SettingsRow
          label="Start or stop dictation"
          description="Press once to start listening, again to stop."
          control={
            <span
              className="font-mono text-ui-base text-foreground"
              data-testid="settings-voice-toggle-keys"
            >
              {toggleKeys}
            </span>
          }
        />
        <SettingsRow
          label="Hold to dictate"
          description="Listens while you hold the keys and stops when you let go."
          control={
            <span
              className="font-mono text-ui-base text-foreground"
              data-testid="settings-voice-hold-keys"
            >
              {holdKeys}
            </span>
          }
        />
        {platform.startVoiceConversation ? (
          <SettingsRow
            label="Start or stop voice mode"
            description="In an open task, starts voice mode, or stops it when it is on."
            control={
              <span
                className="font-mono text-ui-base text-foreground"
                data-testid="settings-voice-mode-keys"
              >
                {voiceModeKeys}
              </span>
            }
          />
        ) : null}
        {platform.getVoiceModeShortcutStatus && platform.startVoiceConversation ? (
          <GlobalShortcutSettingRows
            enabled={voiceModeShortcutEnabled}
            shortcut={voiceModeAccelerator}
            defaultShortcut={DEFAULT_VOICE_MODE_GLOBAL_SHORTCUT}
            save={async (patch) => {
              await update({
                ...(patch.enabled !== undefined ? { voiceModeGlobalShortcutEnabled: patch.enabled } : {}),
                ...(patch.shortcut !== undefined ? { voiceModeGlobalShortcut: patch.shortcut } : {}),
              });
            }}
            readStatus={undefined}
            status={voiceModeShortcut}
            otherGlobalShortcuts={[
              ...sharedShortcutConflicts,
              ...(settings?.globalDictationShortcutEnabled
                ? [{ accelerator: globalDictationAccelerator, name: "Dictate into any app" }]
                : []),
            ]}
            messages={{
              title: "settings.quickEntry.title",
              description: "settings.quickEntry.description",
              shortcutLabel: "settings.quickEntry.shortcutLabel",
              inUse: "settings.globalShortcut.error.inUse",
              saveFailed: "settings.quickEntry.error.saveFailed",
            }}
            copy={{
              title: "Voice mode from any app",
              description: `Press ${formatQuickEntryShortcut(voiceModeAccelerator)} to start or stop voice mode in the front Orvlet window, even when another app is active.`,
              shortcutLabel: "Voice mode shortcut",
              inUse: "That shortcut is in use.",
              invalid: "The saved shortcut is not valid.",
              unsupported: "The Voice Mode global shortcut is unavailable.",
              saveFailed: "Could not save the voice setting.",
            }}
            disabled={!status.supported}
            testIdPrefix="settings-voice-mode-global-shortcut"
            logScope="voice mode"
          />
        ) : null}
        {platform.captureVoiceScreenContext && platform.startVoiceConversation ? (
          // Screen context for voice mode (specs/voice-screen-context.md).
          <SwitchRow
            label="Let voice mode see your screen when you ask"
            description="When you ask about your screen ('look at my screen', 'what's on my screen'), the window of the app in front is captured and sent with that message. Needs the Screen Recording permission, which Orvlet never requests from here."
            checked={settings?.voiceScreenContextEnabled === true}
            disabled={!status.supported}
            testId="settings-voice-screen-context"
            onChange={(checked) => save({ voiceScreenContextEnabled: checked })}
          />
        ) : null}
        {platform.getGlobalDictationShortcutStatus ? (
          // Dictate into any app (specs/global-transcription-hotkey.md).
          <GlobalShortcutSettingRows
            enabled={settings?.globalDictationShortcutEnabled === true}
            shortcut={globalDictationAccelerator}
            defaultShortcut={DEFAULT_GLOBAL_DICTATION_SHORTCUT}
            save={async (patch) => {
              await update({
                ...(patch.enabled !== undefined
                  ? { globalDictationShortcutEnabled: patch.enabled }
                  : {}),
                ...(patch.shortcut !== undefined
                  ? { globalDictationShortcut: patch.shortcut }
                  : {}),
              });
            }}
            readStatus={readGlobalDictationStatus}
            otherGlobalShortcuts={[
              ...sharedShortcutConflicts,
              ...(voiceModeShortcutEnabled
                ? [{ accelerator: voiceModeAccelerator, name: "Voice mode from any app" }]
                : []),
            ]}
            messages={{
              title: "settings.quickEntry.title",
              description: "settings.quickEntry.description",
              shortcutLabel: "settings.quickEntry.shortcutLabel",
              inUse: "settings.globalShortcut.error.inUse",
              saveFailed: "settings.quickEntry.error.saveFailed",
            }}
            copy={{
              title: "Dictate into any app",
              description: `Press ${formatQuickEntryShortcut(globalDictationAccelerator)} anywhere to start dictating, again to stop, or Esc to cancel. The text is typed into the text field you were in when Orvlet may control this Mac (Accessibility, granted in Computer Use); otherwise it is copied so you can paste it with ⌘V.`,
              shortcutLabel: "Shortcut",
              inUse: "That shortcut is in use.",
              invalid: "The saved shortcut is not valid.",
              unsupported: "Dictate into any app is available on macOS only.",
              saveFailed: "Could not save the voice setting.",
            }}
            disabled={!status.supported}
            testIdPrefix="settings-voice-global-dictation"
            logScope="global dictation"
          />
        ) : null}
        <div className="flex justify-end border-t border-border px-4 py-3">
          <Button
            type="button"
            size="lg"
            variant="outline"
            onClick={() => {
              setPendingSettingsSectionIntent("shortcuts");
            }}
          >
            Open Shortcuts
          </Button>
        </div>
      </SettingsSubsection>

      {/* specs/sip-call-control-row1536.md */}
      <SipCallSettingsGroup />
    </div>
  );
}
