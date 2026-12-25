/**
 * Settings → Voice rows for the local speech routes (specs/local-speech-routes.md, "Desktop"): the
 * Python and model folders `orvlet speech` runs with, and the Kokoro / voice profile choice for Read
 * aloud and voice mode. Choosing a folder only saves its path; nothing is downloaded.
 */
import { Maya2NativeRow } from "./Maya2NativeRow.js";
import { OpenSpeechModelsSubsection } from "./OpenSpeechModelsSubsection.js";
import { LocalPythonRow } from "./LocalPythonRow.js";
import { TryLocalVoiceRow } from "./TryLocalVoiceRow.js";
import { useEffect, useState } from "react";
import {
  DEFAULT_KOKORO_VOICE,
  DEFAULT_MAYA2_LANGUAGE,
  DEFAULT_MAYA2_VOICE,
  MAYA2_LANGUAGES,
  MAYA2_VOICES,
  SPEECH_OUTPUT_GUARD_DEFAULTS,
  type AppSettings,
  type DesignedVoiceSummary,
  type Maya2Language,
  type VoiceProfileSummary,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { LocalSpeechModelRow } from "@/settings/VoiceEngineRows.js";
import { VoiceProfilesSubsection, type useVoiceProfiles } from "@/settings/VoiceProfilesSubsection.js";
import { DesignedVoicesSubsection, type useDesignedVoices } from "@/settings/DesignedVoicesSubsection.js";
import { SpeechOutputGuardsSubsection } from "@/settings/SpeechOutputGuardsRows.js";

export { TryLocalVoiceRow } from "./TryLocalVoiceRow.js";

export interface LocalSpeechPaths {
  localSpeechPython?: string;
  localSpeechKokoroModelPath?: string;
  localSpeechSenseVoiceModelPath?: string;
  localSpeechGraniteSpeech5ModelPath?: string;
  localSpeechPhonon2ModelPath?: string;
  localSpeechMing3AsrModelPath?: string;
  localSpeechCloneModelPath?: string;
  localSpeechVoiceDesignModelPath?: string;
  localSpeechMaya2ModelPath?: string;
}

export function LocalSpeechModelsSubsection({
  paths,
  onSave,
}: {
  paths: LocalSpeechPaths;
  onSave(patch: Partial<LocalSpeechPaths>): Promise<void>;
}) {
  return (
    <SettingsSubsection
      title="Local speech models"
      description="Kokoro, Maya 2 Native, SenseVoice, Granite-Speech 5.0, Gradium Phonon 2, Ming 3.0 ASR and voice profiles run on this Mac with `orvlet speech`, from model folders you placed here yourself. Nothing is downloaded automatically, every model's license is disclosed below before you fetch weights, and the speech helper refuses every network connection."
    >
      <LocalPythonRow path={paths.localSpeechPython} onChange={(path) => onSave({ localSpeechPython: path })} />
      <LocalSpeechModelRow
        label="Kokoro folder"
        description="mlx-community/Kokoro-82M-bf16: kokoro-v1_0.safetensors, config.json and voices/. Pre-download license: Apache-2.0 (permissive)."
        path={paths.localSpeechKokoroModelPath}
        testId="settings-local-speech-kokoro"
        disabled={false}
        onChange={(path) => onSave({ localSpeechKokoroModelPath: path })}
      />
      <LocalSpeechModelRow
        label="SenseVoice folder"
        description="mlx-community/SenseVoiceSmall, for dictation. Pre-download license: FunASR Model License."
        path={paths.localSpeechSenseVoiceModelPath}
        testId="settings-local-speech-sensevoice"
        disabled={false}
        onChange={(path) => onSave({ localSpeechSenseVoiceModelPath: path })}
      />
      <LocalSpeechModelRow
        label="Granite-Speech 5.0 folder"
        description="ibm-granite/granite-speech-5.0-470m-turboctc (~950 MB), for dictation (1.2 s load, 0.46 s transcribe on 24 kHz test clip). Pre-download license: Apache-2.0 (permissive)."
        path={paths.localSpeechGraniteSpeech5ModelPath}
        testId="settings-local-speech-granite-speech5"
        disabled={false}
        onChange={(path) => onSave({ localSpeechGraniteSpeech5ModelPath: path })}
      />
      <LocalSpeechModelRow
        label="Gradium Phonon 2 folder"
        description="mlx-community/Phonon-2 (~350 MB), for multilingual dictation (1.1 s load, 0.49 s transcribe on 24 kHz test clip). Pre-download license: CC-BY-4.0 (permissive with attribution)."
        path={paths.localSpeechPhonon2ModelPath}
        testId="settings-local-speech-phonon2"
        disabled={false}
        onChange={(path) => onSave({ localSpeechPhonon2ModelPath: path })}
      />
      <LocalSpeechModelRow
        label="Ming 3.0 ASR tiny folder"
        description="mlx-community/Ming-3.0-asr-tiny-4bit (~5.8 GB), for multilingual dictation (en, zh, ja, ko, yue). Pre-download license: Apache-2.0 (permissive)."
        path={paths.localSpeechMing3AsrModelPath}
        testId="settings-local-speech-ming3-asr"
        disabled={false}
        onChange={(path) => onSave({ localSpeechMing3AsrModelPath: path })}
      />
      <div data-testid="settings-local-speech-qwen3-clone-row">
        <LocalSpeechModelRow
          label="Voice profile model (Qwen3-TTS Base)"
          description="A Qwen3-TTS 12Hz Base folder (0.6B or 1.7B). Only Base checkpoints take a reference voice. Pre-download license: Apache-2.0."
          path={paths.localSpeechCloneModelPath}
          testId="settings-local-speech-clone"
          disabled={false}
          onChange={(path) => onSave({ localSpeechCloneModelPath: path })}
        />
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 text-ui-xs text-foreground-subtle">
          <Badge variant="outline" data-testid="settings-tts-cap-qwen3-cloning">Voice cloning</Badge>
          <Badge variant="outline">Apache-2.0</Badge>
        </div>
      </div>
      <div data-testid="settings-local-speech-qwen3-design-row">
        <LocalSpeechModelRow
          label="Voice design model (Qwen3-TTS VoiceDesign)"
          description="A Qwen3-TTS 12Hz VoiceDesign folder, to design voices from a description. Designed voices are then spoken with the voice profile model above. Pre-download license: Apache-2.0."
          path={paths.localSpeechVoiceDesignModelPath}
          testId="settings-local-speech-voice-design"
          disabled={false}
          onChange={(path) => onSave({ localSpeechVoiceDesignModelPath: path })}
        />
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 text-ui-xs text-foreground-subtle">
          <Badge variant="outline" data-testid="settings-tts-cap-qwen3-design">Instruction voice design</Badge>
          <Badge variant="outline">Apache-2.0</Badge>
        </div>
      </div>
      <LocalSpeechModelRow
        label="Maya 2 Native folder"
        description="maya-research/maya2-native (~5.1 GB: model-0000N-of-00002.safetensors, backbone/, voices/) or its mlx-audio 8-bit conversion aruntemme/maya2-native-mlx-8bit (~3.3 GB: model.safetensors, config.json, backbone/, voices/); the Mimi codec comes from codec/ or the local Hugging Face cache. 20 named voices for Indian languages and English. Pre-download license: Apache-2.0 (permissive)."
        path={paths.localSpeechMaya2ModelPath}
        testId="settings-local-speech-maya2"
        disabled={false}
        onChange={(path) => onSave({ localSpeechMaya2ModelPath: path })}
      />
    </SettingsSubsection>
  );
}

/** The Kokoro voices in the chosen folder. */
export function KokoroVoiceRow({ voice, onChange }: { voice: string | undefined; onChange(voice: string): Promise<void> }) {
  const platform = useOptionalPlatform();
  const [voices, setVoices] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!platform?.listKokoroVoices) return;
    let alive = true;
    void platform.listKokoroVoices().then(
      (result) => {
        if (!alive) return;
        if (result.ok) setVoices(result.voices);
        else setProblem(result.message);
      },
      () => undefined,
    );
    return () => { alive = false; };
  }, [platform]);
  const current = voice ?? DEFAULT_KOKORO_VOICE;
  const list = voices && !voices.includes(current) ? [current, ...voices] : (voices ?? [current]);
  return (
    <SettingsRow
      label="Kokoro voice"
      description={problem ?? "A voice file from the Kokoro folder's voices/. Rendered on this Mac."}
      controlLayout="wide"
      control={
        <Select value={current} onValueChange={(value) => void onChange(value)}>
          <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Kokoro voice" data-testid="settings-voice-kokoro-voice"><SelectValue /></SelectTrigger>
          <SelectContent>
            {list.map((name) => <SelectItem key={name} value={name}>{voices && !voices.includes(name) ? `${name} (not in the folder)` : name}</SelectItem>)}
          </SelectContent>
        </Select>
      }
    />
  );
}

/** Which consented profile Read aloud and voice mode speak with. */
export function VoiceProfileVoiceRow({ profileId, profiles, onChange }: {
  profileId: string | undefined; profiles: VoiceProfileSummary[] | null; onChange(profileId: string): Promise<void>;
}) {
  const selected = profiles?.find((profile) => profile.id === profileId);
  return (
    <SettingsRow
      label="Voice profile"
      description={
        profiles && profiles.length === 0 ? "Create a voice profile below first."
          : profileId && profiles && !selected ? "The chosen profile was deleted; Read aloud and voice mode use the system voice until you choose another."
          : "Speaks in the voice of a profile you created with consent. Rendered on this Mac with the voice profile model."
      }
      controlLayout="wide"
      control={
        <Select value={selected ? selected.id : ""} onValueChange={(value) => void onChange(value)} disabled={!profiles?.length}>
          <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Voice profile" data-testid="settings-voice-profile-voice"><SelectValue placeholder="Choose a profile" /></SelectTrigger>
          <SelectContent>
            {(profiles ?? []).map((profile) => <SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}
          </SelectContent>
        </Select>
      }
    />
  );
}

/** Which designed voice (row 1636) Read aloud and voice mode speak with. */
export function DesignedVoiceVoiceRow({ voiceId, voices, onChange }: {
  voiceId: string | undefined; voices: DesignedVoiceSummary[] | null; onChange(voiceId: string): Promise<void>;
}) {
  const selected = voices?.find((voice) => voice.id === voiceId);
  return (
    <SettingsRow
      label="Designed voice"
      description={
        voices && voices.length === 0 ? "Design and keep a voice below first."
          : voiceId && voices && !selected ? "The chosen voice was deleted; Read aloud and voice mode use the system voice until you choose another."
          : "A voice you designed from a description. Rendered on this Mac with the voice profile model."
      }
      controlLayout="wide"
      control={
        <Select value={selected ? selected.id : ""} onValueChange={(value) => void onChange(value)} disabled={!voices?.length}>
          <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Designed voice" data-testid="settings-voice-designed-voice"><SelectValue placeholder="Choose a designed voice" /></SelectTrigger>
          <SelectContent>
            {(voices ?? []).map((voice) => <SelectItem key={voice.id} value={voice.id}>{voice.name}</SelectItem>)}
          </SelectContent>
        </Select>
      }
    />
  );
}

type Save = (patch: Partial<AppSettings>) => Promise<void>;

/** Maya 2 Native named voice and language selector (rows 2415, 2717). */
export function Maya2VoiceRow({ voice, language, onVoiceChange, onLanguageChange }: {
  voice: string | undefined; language: Maya2Language | undefined;
  onVoiceChange(voice: string): Promise<void>; onLanguageChange(language: Maya2Language): Promise<void>;
}) {
  const currentVoice = voice ?? DEFAULT_MAYA2_VOICE;
  const currentLang = language ?? DEFAULT_MAYA2_LANGUAGE;
  return (
    <SettingsRow
      label="Maya 2 Native voice"
      description="Named speaker and language from maya-research/maya2-native (Apache-2.0). Rendered locally on this Mac."
      controlLayout="wide"
      control={
        <div className="flex w-full gap-2">
          <Select value={currentVoice} onValueChange={(value) => void onVoiceChange(value)}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Maya 2 voice" data-testid="settings-voice-maya2-voice"><SelectValue /></SelectTrigger>
            <SelectContent>{MAYA2_VOICES.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={currentLang} onValueChange={(value) => void onLanguageChange(value as Maya2Language)}>
            <SelectTrigger size="lg" className="w-28 shrink-0 justify-between" aria-label="Maya 2 language" data-testid="settings-voice-maya2-language"><SelectValue /></SelectTrigger>
            <SelectContent>{MAYA2_LANGUAGES.map((tag) => <SelectItem key={tag} value={tag}>{tag}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      }
    />
  );
}

/** Read aloud → the Kokoro, Maya 2 Native or voice profile rows of the chosen Voice type. */
export function LocalSpeechVoiceRows({
  source,
  settings,
  profiles,
  designedVoices = null,
  save,
}: {
  source: "kokoro" | "maya2" | "voiceProfile" | "designedVoice" | "voxcpm2" | "zonos2" | "fish-s2-pro";
  settings: Partial<AppSettings>;
  profiles: VoiceProfileSummary[] | null;
  designedVoices?: DesignedVoiceSummary[] | null;
  save: Save;
}) {
  const guardLimits = {
    maxRedraws: settings.speechOutputMaxRedraws ?? SPEECH_OUTPUT_GUARD_DEFAULTS.maxRedraws,
    redrawBudgetMs: settings.speechOutputRedrawBudgetMs ?? SPEECH_OUTPUT_GUARD_DEFAULTS.redrawBudgetMs,
  };
  if (source === "voxcpm2" || source === "zonos2" || source === "fish-s2-pro") {
    return <TryLocalVoiceRow route={source} guardLimits={guardLimits} />;
  }
  if (source === "maya2") {
    return (
      <>
        <Maya2VoiceRow
          voice={settings.readAloudMaya2Voice}
          language={settings.readAloudMaya2Language}
          onVoiceChange={(voice) => save({ readAloudMaya2Voice: voice })}
          onLanguageChange={(language) => save({ readAloudMaya2Language: language })}
        />
        <TryLocalVoiceRow
          route="maya2"
          guardLimits={guardLimits}
          voice={settings.readAloudMaya2Voice ?? DEFAULT_MAYA2_VOICE}
          language={settings.readAloudMaya2Language ?? DEFAULT_MAYA2_LANGUAGE}
        />
      </>
    );
  }
  if (source === "designedVoice") {
    const chosenVoice = settings.readAloudDesignedVoiceId;
    return (
      <>
        <DesignedVoiceVoiceRow voiceId={chosenVoice} voices={designedVoices} onChange={(voiceId) => save({ readAloudDesignedVoiceId: voiceId })} />
        <TryLocalVoiceRow
          route="designedVoice"
          guardLimits={guardLimits}
          {...(chosenVoice && designedVoices?.some((voice) => voice.id === chosenVoice) ? { designedVoiceId: chosenVoice } : {})}
        />
      </>
    );
  }
  if (source === "kokoro") {
    return (
      <>
        <KokoroVoiceRow
          key={settings.localSpeechKokoroModelPath ?? "none"}
          voice={settings.readAloudKokoroVoice}
          onChange={(voice) => save({ readAloudKokoroVoice: voice })}
        />
        <TryLocalVoiceRow route="kokoro" guardLimits={guardLimits} {...(settings.readAloudKokoroVoice ? { voice: settings.readAloudKokoroVoice } : {})} />
      </>
    );
  }
  const chosen = settings.readAloudVoiceProfileId;
  return (
    <>
      <VoiceProfileVoiceRow profileId={chosen} profiles={profiles} onChange={(profileId) => save({ readAloudVoiceProfileId: profileId })} />
      <TryLocalVoiceRow route="voiceProfile" guardLimits={guardLimits} {...(chosen && profiles?.some((profile) => profile.id === chosen) ? { profileId: chosen } : {})} />
    </>
  );
}

/** Settings → Voice → Local speech models and Voice profiles. */
export function LocalSpeechSubsections({
  settings,
  voiceProfiles,
  chosenProfileId,
  designedVoices,
  chosenDesignedVoiceId,
  save,
}: {
  settings: Partial<AppSettings>;
  voiceProfiles: ReturnType<typeof useVoiceProfiles>;
  chosenProfileId: string | undefined;
  designedVoices?: ReturnType<typeof useDesignedVoices>;
  chosenDesignedVoiceId?: string | undefined;
  save: Save;
}) {
  return (
    <>
      <LocalSpeechModelsSubsection
        paths={{
          ...(settings.localSpeechPython ? { localSpeechPython: settings.localSpeechPython } : {}),
          ...(settings.localSpeechKokoroModelPath ? { localSpeechKokoroModelPath: settings.localSpeechKokoroModelPath } : {}),
          ...(settings.localSpeechSenseVoiceModelPath ? { localSpeechSenseVoiceModelPath: settings.localSpeechSenseVoiceModelPath } : {}),
          ...(settings.localSpeechGraniteSpeech5ModelPath ? { localSpeechGraniteSpeech5ModelPath: settings.localSpeechGraniteSpeech5ModelPath } : {}),
          ...(settings.localSpeechPhonon2ModelPath ? { localSpeechPhonon2ModelPath: settings.localSpeechPhonon2ModelPath } : {}),
          ...(settings.localSpeechMing3AsrModelPath ? { localSpeechMing3AsrModelPath: settings.localSpeechMing3AsrModelPath } : {}),
          ...(settings.localSpeechCloneModelPath ? { localSpeechCloneModelPath: settings.localSpeechCloneModelPath } : {}),
          ...(settings.localSpeechVoiceDesignModelPath ? { localSpeechVoiceDesignModelPath: settings.localSpeechVoiceDesignModelPath } : {}),
          ...(settings.localSpeechMaya2ModelPath ? { localSpeechMaya2ModelPath: settings.localSpeechMaya2ModelPath } : {}),
        }}
        onSave={(patch) => save(patch)}
      />
      <SpeechOutputGuardsSubsection settings={settings} save={save} />
      <OpenSpeechModelsSubsection settings={settings} save={save} />
      <Maya2NativeRow />
      <VoiceProfilesSubsection
        profiles={voiceProfiles.profiles}
        problem={voiceProfiles.problem}
        refresh={voiceProfiles.refresh}
        chosenProfileId={chosenProfileId}
        onChosenDeleted={() => save({ readAloudVoiceSource: "system" })}
      />
      {designedVoices ? (
        <DesignedVoicesSubsection
          designed={designedVoices}
          chosenVoiceId={chosenDesignedVoiceId}
          onChosenDeleted={() => save({ readAloudVoiceSource: "system" })}
        />
      ) : null}
    </>
  );
}
