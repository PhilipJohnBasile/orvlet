import {
  LOCAL_TRANSCRIPTION_CHANNEL,
  localTranscriptionCommandSchema,
  nativeSpeechAssetId,
  nativeSpeechAssetSchema,
  transcriptionCatalogSchema,
  type TranscriptionModel,
} from "@orvlet/shared/local-transcription";
import {
  voiceHelperStatusResultSchema,
  type AppSettings,
  type AppSettingsPatch,
  type VoiceStatus,
} from "@orvlet/shared";
import type { SettingsWriteAdmission } from "@orvlet/services/setting/settingService";
import type { VoiceController } from "./voiceControllerTypes.js";

interface Sender {
  id: number;
  isDestroyed(): boolean;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}
interface LocalSettings {
  get(): Promise<AppSettings>;
  update(patch: AppSettingsPatch, admission: SettingsWriteAdmission): Promise<void>;
}
type NativeVoice = Pick<
  VoiceController,
  "getStatus" | "listLanguages" | "installLanguage" | "recentDictations"
>;

class NativeSpeechUnavailableError extends Error {}

/** Native asset projection and sender-scoped mutation admission. No capture or permission port. */
export function registerLocalTranscriptionIpc(
  ipc: {
    handle(
      channel: string,
      handler: (event: { sender: Sender }, payload: unknown) => Promise<unknown>,
    ): void;
  },
  voiceReady: Promise<NativeVoice>,
  settings: LocalSettings,
  /** The OS's ordered preferred-language list (Electron `app.getPreferredSystemLanguages()`); used only when no spoken language is chosen. */
  systemLanguages: () => readonly string[] = () => [],
): void {
  const owners = new Map<
    number,
    { key: string; retired: Set<string>; operation?: { id: string; cancelled: boolean } }
  >();
  const invalidate = (id: number) => {
    const owner = owners.get(id);
    if (owner?.operation) owner.operation.cancelled = true;
    if (owner) {
      owner.retired.add(owner.key);
      owner.key = "";
    }
  };
  ipc.handle(LOCAL_TRANSCRIPTION_CHANNEL, async ({ sender }, raw) => {
    const command = localTranscriptionCommandSchema.parse(raw);
    if (sender.isDestroyed()) throw new Error("The speech setup window is closed.");
    let owner = owners.get(sender.id);
    if (command.kind === "open") {
      if (owner?.retired.has(command.ownerKey))
        throw new Error("This speech setup owner has retired.");
      if (!owner) {
        owner = { key: command.ownerKey, retired: new Set() };
        owners.set(sender.id, owner);
        sender.once("destroyed", () => {
          invalidate(sender.id);
          owners.delete(sender.id);
        });
        sender.on("render-process-gone", () => invalidate(sender.id));
        sender.on("did-start-navigation", (...args) => {
          if (args[3] === true) invalidate(sender.id);
        });
      } else if (owner.key !== command.ownerKey) {
        if (owner.retired.size >= 128)
          throw new Error("Reopen this window to begin a new speech setup owner.");
        invalidate(sender.id);
        owner.key = command.ownerKey;
      }
      return true;
    }
    if (!owner || owner.key !== command.ownerKey)
      throw new Error("This speech setup owner is no longer current.");
    if (command.kind === "cancel") {
      if (owner.operation?.id === command.operationId) owner.operation.cancelled = true;
      return true;
    }
    if (owner.operation) owner.operation.cancelled = true;
    const operation = { id: command.operationId, cancelled: false };
    owner.operation = operation;
    const current = () =>
      !sender.isDestroyed() &&
      owners.get(sender.id) === owner &&
      owner.key === command.ownerKey &&
      owner.operation === operation &&
      !operation.cancelled;
    const admit = () => {
      if (!current()) throw new Error("The speech setup operation was cancelled or replaced.");
    };
    const voice = await voiceReady;
    admit();
    const status = async (language: string) => {
      admit();
      const result: VoiceStatus = await voice.getStatus(language);
      admit();
      if (!result.supported || result.language?.availability === "unsupported")
        throw new NativeSpeechUnavailableError("Native on-device speech is unavailable for this language.");
      if (result.error || !result.engine || !result.language?.resolved)
        throw new Error("Native speech status could not be verified.");
      // Reuse the native helper's runtime contract; permission values are only read, never requested.
      voiceHelperStatusResultSchema.parse({
        engine: result.engine,
        microphone: result.microphone,
        speechRecognition: result.speechRecognition,
        language: result.language,
        punctuationSupported: result.punctuationSupported ?? true,
        active: false,
      });
      return {
        engine: result.engine,
        language: result.language.resolved,
        installed: result.language.availability === "installed",
      };
    };
    try {
      // Row 3245: with no chosen spoken language the setup proposes for the OS's preferred languages, in the user's
      // order (macOS Language & Region), independently of the English interface. Only valid tags, at most 8; an empty
      // list stays "unavailable" and never guesses.
      if (command.kind === "preferences") {
        const tags: string[] = [];
        for (const raw of systemLanguages()) {
          try {
            const tag = Intl.getCanonicalLocales(String(raw).replace(/_/gu, "-"))[0];
            if (tag && !tags.includes(tag)) tags.push(tag);
          } catch {
            // an unparsable entry is skipped, not guessed
          }
          if (tags.length >= 8) break;
        }
        return tags;
      }
      if (command.kind === "catalog") {
        const languages = await voice.listLanguages();
        admit();
        if (!languages.length || languages.length > 256)
          throw new Error("The native speech catalog is unavailable.");
        const models = new Map<string, TranscriptionModel>();
        for (const entry of languages) {
          let asset: Awaited<ReturnType<typeof status>>;
          try { asset = await status(entry.id); } catch (error) {
            if (error instanceof NativeSpeechUnavailableError) continue;
            throw error;
          }
          const id = nativeSpeechAssetId(asset.engine, asset.language);
          models.set(id, {
            id,
            name: `macOS on-device speech (${asset.language})`,
            backend: asset.engine,
            source: "macOS Speech framework: native supported-locale and asset status",
            license: "OS-managed speech asset; macOS terms apply",
            compatible: true,
            languages: [asset.language],
            installed: asset.installed,
            accuracy: [],
          });
        }
        if (!models.size) throw new Error("The native speech catalog has no available verified assets.");
        const saved = await settings.get();
        admit();
        let selectedModelId: string | undefined;
        let selectionUnavailable = false;
        if (!saved.voiceDictationEngine || saved.voiceDictationEngine === "onDevice") {
          try {
            const selected = await status(saved.voiceLanguage ?? "system");
            const id = nativeSpeechAssetId(selected.engine, selected.language);
            if (models.has(id)) selectedModelId = id;else selectionUnavailable = true;
          } catch (error) {
            if (!(error instanceof NativeSpeechUnavailableError)) throw error;
            selectionUnavailable = true;
          }
        } else selectedModelId = `Configured engine: ${saved.voiceDictationEngine}`;
        return transcriptionCatalogSchema.parse({
          models: [...models.values()],
          selectedModelId,
          selectionUnavailable,
          recordedTestTranscript: voice.recentDictations()[0]?.text,
        });
      }
      const [, engine, language] = nativeSpeechAssetSchema.parse(JSON.parse(command.modelId));
      if (nativeSpeechAssetId(engine, language) !== command.modelId)
        throw new Error("Invalid native speech asset identity.");
      const verify = async () => {
        const actual = await status(language);
        return actual.engine === engine && actual.language === language && actual.installed;
      };
      if (command.kind === "verify") return await verify();
      if (command.kind === "download") {
        const actual = await status(language);
        if (actual.engine !== engine || actual.language !== language)
          throw new Error("The native speech asset identity changed.");
        if (actual.installed) return true;
        admit(); // Mutation linearizes at native install dispatch; an admitted OS install may finish after cancel.
        const result = await voice.installLanguage(language);
        admit();
        if (!result.ok) throw new Error(result.message);
        return true;
      }
      if (command.language !== language || !(await verify()))
        throw new Error("The selected native speech asset is not ready.");
      const before = await settings.get();
      admit();
      await settings.update(
        { voiceLanguage: language, voiceDictationEngine: "onDevice" },
        {
          current,
          accepts: (latest) =>
            latest.voiceLanguage === before.voiceLanguage &&
            latest.voiceDictationEngine === before.voiceDictationEngine,
          verify: async () => {
            admit();
            const ready = await verify();
            admit();
            return ready;
          },
        },
      );
      admit();
      return true;
    } finally {
      if (owner.operation === operation) owner.operation = undefined;
    }
  });
}
