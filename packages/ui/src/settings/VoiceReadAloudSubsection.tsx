// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Settings → Voice → Read aloud subsection (system voice, neural voice, or local speech routes).

import type { AppSettings, DesignedVoiceSummary, VoiceProfileSummary } from "@orvlet/shared";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { ReadAloudPitchRow, ReadAloudVoiceRow } from "@/settings/VoiceEngineRows.js";
import { NeuralSpeechRows, ReadAloudSourceRow, type ReadAloudVoiceSource } from "@/settings/NeuralSpeechRows.js";
import { LocalSpeechVoiceRows } from "@/settings/LocalSpeechRows.js";

export function resolveReadAloudVoiceSource(
  storedSource: AppSettings["readAloudVoiceSource"],
): ReadAloudVoiceSource {
  return storedSource === "neural" ||
    storedSource === "kokoro" ||
    storedSource === "maya2" ||
    storedSource === "voiceProfile" ||
    storedSource === "designedVoice" ||
    storedSource === "voxcpm2" ||
    storedSource === "zonos2" ||
    storedSource === "fish-s2-pro"
    ? storedSource
    : "system";
}

function isLocalRouteVoiceSource(
  source: ReadAloudVoiceSource,
): source is "kokoro" | "maya2" | "voiceProfile" | "designedVoice" | "voxcpm2" | "zonos2" | "fish-s2-pro" {
  return (
    source === "kokoro" ||
    source === "maya2" ||
    source === "voiceProfile" ||
    source === "designedVoice" ||
    source === "voxcpm2" ||
    source === "zonos2" ||
    source === "fish-s2-pro"
  );
}

export function VoiceReadAloudSubsection({
  readAloudSource,
  localRoutes,
  hasNeuralStatus,
  settings,
  profiles,
  designedVoices,
  save,
}: {
  readAloudSource: ReadAloudVoiceSource;
  localRoutes: boolean;
  hasNeuralStatus: boolean;
  settings: Partial<AppSettings> | null | undefined;
  profiles: VoiceProfileSummary[] | null;
  designedVoices: DesignedVoiceSummary[] | null;
  save(patch: Partial<AppSettings>): Promise<void>;
}) {
  return (
    <SettingsSubsection
      title="Read aloud"
      description="The Read aloud button on assistant messages."
    >
      {hasNeuralStatus || localRoutes ? (
        <ReadAloudSourceRow
          source={readAloudSource}
          localRoutes={localRoutes}
          onChange={(source) => save({ readAloudVoiceSource: source })}
        />
      ) : null}
      {isLocalRouteVoiceSource(readAloudSource) && localRoutes ? (
        <LocalSpeechVoiceRows
          source={readAloudSource}
          settings={settings ?? {}}
          profiles={profiles}
          designedVoices={designedVoices}
          save={save}
        />
      ) : readAloudSource === "neural" && hasNeuralStatus ? (
        <NeuralSpeechRows
          voice={settings?.readAloudNeuralVoice}
          emotion={settings?.readAloudNeuralEmotion}
          onVoiceChange={(voice) => save({ readAloudNeuralVoice: voice })}
          onEmotionChange={(emotion) => save({ readAloudNeuralEmotion: emotion })}
        />
      ) : (
        <ReadAloudVoiceRow
          voice={settings?.readAloudEngineVoice || undefined}
          onChange={(voice) => save({ readAloudEngineVoice: voice })}
        />
      )}
      {(settings?.readAloudEngineVoice && readAloudSource === "system") || readAloudSource === "neural" ? (
        <ReadAloudPitchRow
          pitch={settings?.readAloudEnginePitch ?? 0}
          onChange={(pitch) => save({ readAloudEnginePitch: pitch })}
        />
      ) : null}
    </SettingsSubsection>
  );
}
