import { LocalTranscriptionModels } from "@/settings/LocalTranscriptionModels.js";
import { DownloadIcon } from "lucide-react";
import {
  VOICE_LANGUAGE_SYSTEM,
  type VoiceDictationEngine,
  type VoiceInputDevice,
  type VoiceLanguageOption,
  type VoiceStatus,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { LocalSpeechModelRow, TranscriptionEngineRow } from "@/settings/VoiceEngineRows.js";
import { VoiceDictionaryRow } from "@/settings/VoiceDictionaryRow.js";
import { VoiceMicrophoneRow } from "@/settings/VoiceMicrophoneRow.js";

export type VoiceDictationSettingsPatch = {
  voiceLanguage?: string;
  voiceInsertPunctuation?: boolean;
  voiceDictationEngine?: VoiceDictationEngine;
  selectedMicrophone?: string;
  voiceRemoveFillerWords?: boolean;
  voiceHoldToDictate?: boolean;
  voiceCustomVocabulary?: string[];
  voiceWhisperModelPath?: string;
  voiceSileroVadModelPath?: string;
};

const languageNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" });
  } catch {
    return null;
  }
})();

export function voiceLanguageLabel(tag: string): string {
  try {
    const name = languageNames?.of(tag);
    return name && name !== tag ? `${name} (${tag})` : tag;
  } catch {
    return tag;
  }
}

function availabilityText(status: VoiceStatus): string {
  switch (status.language?.availability) {
    case "installed":
      return "Installed on this Mac";
    case "downloadable":
      return "Available to download";
    case "unsupported":
      return "Not available on this Mac";
    default:
      return "Unknown";
  }
}

function unsupportedText(status: VoiceStatus): string | null {
  switch (status.unsupportedReason) {
    case "platform":
      return "Voice input is available on macOS only.";
    case "os-version":
      return "Voice input needs macOS 14 or later.";
    case "helper-missing":
      return "This build does not include the voice helper. Build it with `pnpm --filter @orvlet/desktop prepare:voice` (needs the Xcode command line tools), then restart Orvlet.";
    default:
      return null;
  }
}

/** Settings → Voice dictation language, local availability and input preferences. */
export function VoiceDictationSection({
  status,
  language,
  options,
  installing,
  onInstall,
  punctuation,
  removeFillerWords,
  holdToDictate,
  dictationEngine,
  whisperModelPath,
  vadModelPath,
  selectedMicrophone,
  devices,
  devicesMessage,
  vocabulary,
  onSave,
  canSelectEngine,
  canSelectMicrophone,
}: {
  status: VoiceStatus;
  language: string;
  options: VoiceLanguageOption[];
  installing: boolean;
  onInstall(): Promise<void>;
  punctuation: boolean;
  removeFillerWords: boolean;
  holdToDictate: boolean;
  dictationEngine: VoiceDictationEngine;
  whisperModelPath?: string;
  vadModelPath?: string;
  selectedMicrophone: string;
  devices: VoiceInputDevice[];
  devicesMessage: string | null;
  vocabulary: string[];
  onSave(patch: VoiceDictationSettingsPatch): Promise<void>;
  canSelectEngine: boolean;
  canSelectMicrophone: boolean;
}) {
  const unsupported = unsupportedText(status);
  const systemLabel =
    status.language?.requested === VOICE_LANGUAGE_SYSTEM && status.language.resolved
      ? `System default: ${voiceLanguageLabel(status.language.resolved)}`
      : "System default";

  return (
    <SettingsSubsection
      title="Dictation"
      description="Dictate into the composer and Quick Entry. Speech is recognized on this Mac by Apple's on-device recognizer; audio and text are never sent to a server. When a language is not available on device, Orvlet does not dictate."
    >
      <LocalTranscriptionModels language={language} />
      {unsupported ? (
        <p
          className="px-4 py-3 text-ui-base text-foreground-subtle"
          data-testid="settings-voice-unsupported"
        >
          {unsupported}
        </p>
      ) : null}
      {status.error ? (
        <p className="px-4 py-3 text-ui-base text-foreground-subtle">{status.error}</p>
      ) : null}
      <SettingsRow
        label="Language"
        description="The language you speak. System default follows the Mac's language and region."
        controlLayout="wide"
        control={
          <Select
            value={language}
            disabled={!status.supported}
            onValueChange={(value) => void onSave({ voiceLanguage: value })}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label="Dictation language"
              data-testid="settings-voice-language"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={VOICE_LANGUAGE_SYSTEM}>{systemLabel}</SelectItem>
              {options.map((entry) => (
                <SelectItem key={entry.id} value={entry.id}>
                  {voiceLanguageLabel(entry.id)}
                  {entry.installed ? "" : " (download)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {status.supported && status.language ? (
        <SettingsRow
          label={
            <span className="flex items-center gap-2">
              <StatusDot tone={status.language.availability === "installed" ? "green" : "amber"} />
              On-device availability
              <span
                className="text-ui-sm font-normal text-foreground-subtle"
                data-testid="settings-voice-availability"
              >
                {availabilityText(status)}
              </span>
            </span>
          }
          description={
            status.language.availability === "downloadable"
              ? "macOS can download Apple's speech model for this language once. Recognition then runs on this Mac. Nothing downloads until you choose Download."
              : status.language.availability === "unsupported"
                ? "Choose another language; Orvlet never falls back to server-based recognition."
                : "Dictation in this language works offline."
          }
          control={
            status.language.availability === "downloadable" ? (
              <Button
                type="button"
                size="lg"
                variant="outline"
                disabled={installing}
                data-testid="settings-voice-install"
                onClick={() => void onInstall()}
              >
                <DownloadIcon className="size-4" />
                {installing ? "Downloading…" : "Download for on-device use"}
              </Button>
            ) : null
          }
        />
      ) : null}
      <SwitchRow
        label="Insert punctuation"
        description="Adds periods, commas and question marks as you speak."
        checked={punctuation}
        disabled={
          !status.supported ||
          status.punctuationSupported === false ||
          dictationEngine !== "onDevice"
        }
        testId="settings-voice-punctuation"
        onChange={(checked) => onSave({ voiceInsertPunctuation: checked })}
      />
      <SwitchRow
        label="Clean up dictation"
        description="Drops “um”, “uh”, “erm” and “hmm” and repeated false starts (“I I want”) from dictated text and voice mode messages."
        checked={removeFillerWords}
        disabled={!status.supported}
        testId="settings-voice-filler-words"
        onChange={(checked) => onSave({ voiceRemoveFillerWords: checked })}
      />
      <SwitchRow
        label="Hold to dictate"
        description="Hold the mouse button still in any text field for about half a second to dictate into it; release to insert the text at the cursor. Off by default. No audio is kept."
        checked={holdToDictate}
        disabled={!status.supported}
        testId="settings-voice-hold-to-dictate"
        onChange={(checked) => onSave({ voiceHoldToDictate: checked })}
      />
      {canSelectEngine ? (
        <TranscriptionEngineRow
          engine={dictationEngine}
          disabled={!status.supported}
          onChange={(engine) => onSave({ voiceDictationEngine: engine })}
        />
      ) : null}
      {canSelectEngine && dictationEngine === "localWhisper" ? (
        <>
          <LocalSpeechModelRow
            label="Whisper checkpoint"
            description="A CTranslate2 (faster-whisper) Whisper folder already on this Mac, with model.bin, config.json and tokenizer.json."
            path={whisperModelPath}
            testId="settings-voice-whisper-model"
            disabled={!status.supported}
            onChange={(path) => onSave({ voiceWhisperModelPath: path })}
          />
          <LocalSpeechModelRow
            label="Silero VAD model"
            description="The compiled Core ML Silero voice activity model (a .mlmodelc folder) already on this Mac. Voice mode uses it to end each turn."
            path={vadModelPath}
            testId="settings-voice-vad-model"
            disabled={!status.supported}
            onChange={(path) => onSave({ voiceSileroVadModelPath: path })}
          />
        </>
      ) : null}
      {canSelectMicrophone ? (
        <VoiceMicrophoneRow
          selectedMicrophone={selectedMicrophone}
          devices={devices}
          unavailableMessage={devicesMessage}
          disabled={!status.supported}
          onChange={(deviceId) => onSave({ selectedMicrophone: deviceId })}
        />
      ) : null}
      <VoiceDictionaryRow
        vocabulary={vocabulary}
        disabled={!status.supported}
        onChange={(next) => onSave({ voiceCustomVocabulary: next })}
      />
    </SettingsSubsection>
  );
}
