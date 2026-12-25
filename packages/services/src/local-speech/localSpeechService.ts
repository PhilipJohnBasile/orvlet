// Desktop use of the local speech routes (specs/local-speech-routes.md, "Desktop"). Every route is
// the CLI's own `orvlet speech` command, started from the program the app already runs, in its own
// process group with the Orvlet data root as `ORVLET_STORAGE_DIR`. No model code runs here.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  kokoroVoiceNameSchema,
  isOpenSpeechRouteId,
  localSpeechTranscribeLanguage,
  openSpeechAsrModelSpec,
  openSpeechModelSpec,
  VOICE_PROFILE_CONSENT_STATEMENT,
  type KokoroVoicesResult,
  type LocalSpeechActionResult,
  type LocalSpeechRenderedRoute,
  type LocalSpeechRequest,
  type LocalSpeechResult,
  type LocalSpeechTranscribeRoute,
  type OpenSpeechDiscoveryResult,
  type OpenSpeechRouteId,
  type VoiceProfileResult,
  type VoiceProfilesResult,
  type VoiceProfileSummary,
  type DesignedVoiceRenameRequest,
  type DesignedVoiceResult,
  type DesignedVoiceSaveRequest,
  type DesignedVoicesResult,
  type VoiceDesignRequest,
  type VoiceDesignResult,
  type VoicePreviewAudioResult,
  type VoicePreviewSampleRequest,
  type VoicePreviewsResult,
} from "@orvlet/shared";
import { readAddonPython } from "../media-creation/documentParserRoutes.js";
import { resolveOrvletCliProgram } from "../orvlet-agent/orvletAgentProcessManager.js";
import { getOrvletDataRootDir } from "../paths.js";
import { applyDeliveryControls, resolveSpeechOutputGuardSettings, type SpeechOutputGuardSettings } from "./speechOutputGuard.js";
import { acceptedMedianPitch, renderGuardedSpeech, type SpeechRenderAttempt } from "./guardedLocalSpeech.js";
import {
  NO_PYTHON_MESSAGE,
  createDesignedVoiceMethods,
  profileSummary,
  reasonOf,
  type CliRun,
} from "./localSpeechVoiceHelpers.js";
import {
  buildOpenSpeechCliArgs,
  discoverOpenSpeechInService,
  resolveOpenSpeechAsrModelDir,
  resolveOpenSpeechModelDir,
  type OpenSpeechPathConfig,
} from "./openSpeechDiscovery.js";

/** What Main reads from settings for each call. */
export interface LocalSpeechConfig extends OpenSpeechPathConfig {
  python?: string | undefined;
  kokoroModelPath?: string | undefined;
  senseVoiceModelPath?: string | undefined;
  cloneModelPath?: string | undefined;
  /** The Qwen3-TTS VoiceDesign folder (row 1636). */
  voiceDesignModelPath?: string | undefined;
  /** The maya-research/maya2-native folder (row 2717). */
  maya2ModelPath?: string | undefined;
  /** Local speech output guards (row 2024); absent means one render with today's behavior. */
  outputGuards?: Partial<SpeechOutputGuardSettings> | undefined;
}

export interface LocalSpeechProgram {
  file: string;
  args: string[];
  env: Record<string, string>;
}

export interface LocalSpeechServiceOptions {
  /** The Orvlet CLI; default: the same program the Host runs (`resolveOrvletCliProgram`). */
  program?: () => LocalSpeechProgram | null;
  /** The data root the profiles live under; default `getOrvletDataRootDir()`. */
  dataRoot?: () => string;
  /** The environment the CLI inherits; default `process.env` without NODE_OPTIONS. */
  baseEnv?: () => NodeJS.ProcessEnv;
  /** Longest one CLI call may run before it is stopped (the model load is included). */
  timeoutMs?: number;
  /** Wall clock for the redraw budget; default `Date.now`. */
  now?: () => number;
}

export interface LocalSpeechService {
  synthesize(config: LocalSpeechConfig, request: LocalSpeechRequest, signal: AbortSignal): Promise<LocalSpeechResult>;
  /** Local speech ASR route (`sensevoice`, `granite-speech5`, `phonon2`, `ming3-asr`) on a WAV recording; throws with the CLI's reason. */
  transcribe(
    config: LocalSpeechConfig,
    audio: Uint8Array,
    language: string | undefined,
    signal: AbortSignal,
    route?: LocalSpeechTranscribeRoute,
  ): Promise<string>;
  listKokoroVoices(config: LocalSpeechConfig): Promise<KokoroVoicesResult>;
  discoverOpenSpeechModels(config: LocalSpeechConfig): Promise<OpenSpeechDiscoveryResult>;
  listProfiles(): Promise<VoiceProfilesResult>;
  createProfile(input: { name: string; transcript: string; referencePath: string; source: "file" | "recording" }): Promise<VoiceProfileResult>;
  deleteProfile(profileId: string): Promise<LocalSpeechActionResult>;
  /** Designed voices (row 1636): preview samples of a described voice, kept, renamed or deleted. */
  designVoice(config: LocalSpeechConfig, request: VoiceDesignRequest, signal: AbortSignal): Promise<VoiceDesignResult>;
  listVoicePreviews(): Promise<VoicePreviewsResult>;
  previewSampleAudio(request: VoicePreviewSampleRequest): Promise<VoicePreviewAudioResult>;
  discardVoicePreview(previewId: string): Promise<LocalSpeechActionResult>;
  saveDesignedVoice(request: DesignedVoiceSaveRequest): Promise<DesignedVoiceResult>;
  listDesignedVoices(): Promise<DesignedVoicesResult>;
  renameDesignedVoice(request: DesignedVoiceRenameRequest): Promise<DesignedVoiceResult>;
  deleteDesignedVoice(voiceId: string): Promise<LocalSpeechActionResult>;
}

const OUTPUT_CAP = 1_000_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

type OpenSpeechSynthesisRequest = Extract<LocalSpeechRequest, { route: OpenSpeechRouteId }>;

function isOpenSpeechRequest(request: LocalSpeechRequest): request is OpenSpeechSynthesisRequest {
  return isOpenSpeechRouteId(request.route);
}

export function createLocalSpeechService(options: LocalSpeechServiceOptions = {}): LocalSpeechService {
  const program = options.program ?? (() => resolveOrvletCliProgram({ workspacePath: getOrvletDataRootDir() }));
  const dataRoot = options.dataRoot ?? getOrvletDataRootDir;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  // The previous accepted median pitch per local voice, for the register-jump guard.
  const acceptedPitchByVoice = new Map<string, number>();

  function runCli(args: string[], config: LocalSpeechConfig, signal?: AbortSignal): Promise<CliRun> {
    const cli = program();
    if (!cli) return Promise.resolve({ code: null, stdout: "", stderr: "unavailable: The Orvlet command line is not available in this build.", cancelled: false });
    if (signal?.aborted) return Promise.resolve({ code: null, stdout: "", stderr: "", cancelled: true });
    const { NODE_OPTIONS: _nodeOptions, ...base } = options.baseEnv?.() ?? process.env;
    const env: NodeJS.ProcessEnv = {
      ...base,
      ...cli.env,
      ORVLET_STORAGE_DIR: dataRoot(),
      ...(config.python ? { ORVLET_AUDIO_PYTHON: config.python } : {}),
    };
    if (!config.python) delete env.ORVLET_AUDIO_PYTHON;
    return new Promise((resolve) => {
      // Its own process group: Stop ends the CLI, which ends its helper group and keeps no audio.
      const child = spawn(cli.file, [...cli.args, "speech", ...args], { env, stdio: ["ignore", "pipe", "pipe"], detached: true, shell: false });
      let stdout = "";
      let stderr = "";
      let cancelled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < OUTPUT_CAP) stderr += chunk.toString("utf8");
      });
      const signalGroup = (name: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, name);
        } catch {
          // Already gone.
        }
      };
      const stop = () => {
        cancelled = true;
        // SIGTERM to the CLI only: it stops its helper's group and removes partial files.
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => signalGroup("SIGKILL"), 5_000);
      };
      signal?.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, timeoutMs);
      const finish = (run: CliRun) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", stop);
        resolve(run);
      };
      child.on("error", (error) => finish({ code: null, stdout, stderr: `unavailable: ${error.message}`, cancelled }));
      child.on("close", (code) => finish({ code, stdout, stderr, cancelled }));
    });
  }

  async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-local-speech-"));
    await chmod(dir, 0o700);
    try {
      return await work(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function resolveConfiguredPython(config: LocalSpeechConfig): Promise<LocalSpeechConfig> {
    const explicit = config.python?.trim();
    if (explicit) return { ...config, python: explicit };
    const addon = await readAddonPython(dataRoot());
    return addon ? { ...config, python: addon } : config;
  }

  return {
    async synthesize(config, request, signal) {
      const effectiveConfig = await resolveConfiguredPython(config);
      if (!effectiveConfig.python) return { ok: false, code: "python-missing", message: NO_PYTHON_MESSAGE };
      const baseEnv = options.baseEnv?.() ?? process.env;
      const modelDir = isOpenSpeechRequest(request)
        ? await resolveOpenSpeechModelDir(request.route, effectiveConfig, dataRoot(), baseEnv)
        : request.route === "kokoro"
          ? effectiveConfig.kokoroModelPath
          : request.route === "maya2"
            ? effectiveConfig.maya2ModelPath
            : effectiveConfig.cloneModelPath;
      // A designed voice is spoken by the same Qwen3-TTS Base model as a voice profile.
      if (!modelDir) {
        const folder = isOpenSpeechRequest(request)
          ? (openSpeechModelSpec(request.route)?.name ?? request.route)
          : request.route === "kokoro"
            ? "Kokoro"
            : request.route === "maya2"
              ? "Maya 2 Native"
              : "Qwen3-TTS Base";
        return { ok: false, code: "model-missing", message: `model-missing: choose the ${folder} folder in Settings → Voice → Local speech models.` };
      }
      const guards = config.outputGuards ? resolveSpeechOutputGuardSettings(config.outputGuards) : null;
      const controls = guards
        ? applyDeliveryControls(request.text, guards.allowedControls)
        : { spokenText: request.text, droppedControls: [], allowedControls: [] };
      if (!controls.spokenText) return { ok: false, code: "speech-text-empty", message: "The reply has no words to speak after its delivery controls were removed." };
      return withTempDir(async (dir) => {
        const render = async (attempt: number, text: string): Promise<SpeechRenderAttempt> => {
          const out = join(dir, `speech-${attempt}.wav`);
          const args = isOpenSpeechRequest(request)
            ? buildOpenSpeechCliArgs({ ...request, text }, modelDir, out)
            : request.route === "kokoro"
              ? ["say", "--route", "kokoro", "--model-dir", modelDir, "--voice", request.voice ?? "af_heart", "--text", text, "--out", out, "--json",
                  ...(request.speed !== undefined ? ["--speed", String(request.speed)] : [])]
              : request.route === "maya2"
                ? ["say", "--route", "maya2-native", "--model-dir", modelDir, "--voice", request.voice ?? "Ahana", "--language", request.language ?? "hi", "--text", text, "--out", out, "--json"]
              : request.route === "designedVoice"
                ? ["say", "--route", "qwen3-tts-clone", "--designed-voice", request.voiceId, "--model-dir", modelDir, "--text", text, "--out", out, "--json"]
                : ["say", "--route", "qwen3-tts-clone", "--profile", request.profileId, "--model-dir", modelDir, "--text", text, "--out", out, "--json"];
          const run = await runCli(args, effectiveConfig, signal);
          if (run.cancelled || signal.aborted) return { ok: false, message: "Speech rendering was cancelled.", cancelled: true };
          if (run.code !== 0) return { ok: false, ...reasonOf(run) };
          let result: {
            route?: unknown;
            seconds?: unknown;
            sampleRate?: unknown;
            wavSha256?: unknown;
            wallTimeSeconds?: unknown;
            elapsedSeconds?: unknown;
            loadSeconds?: unknown;
            realTimeFactor?: unknown;
            deterministic?: unknown;
            espeakFallback?: unknown;
          };
          try {
            result = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as typeof result;
          } catch {
            return { ok: false, message: "orvlet speech returned no result." };
          }
          const renderedRoute: LocalSpeechRenderedRoute =
            typeof result.route === "string" && isOpenSpeechRouteId(result.route)
              ? result.route
              : result.route === "qwen3-tts-clone"
                ? "qwen3-tts-clone"
                : result.route === "maya2-native"
                  ? "maya2-native"
                  : "kokoro";
          return {
            ok: true,
            audio: new Uint8Array(await readFile(out)),
            route: renderedRoute,
            seconds: Number(result.seconds ?? 0),
            sampleRate: Number(result.sampleRate ?? 0),
            ...(typeof result.wavSha256 === "string" ? { wavSha256: result.wavSha256 } : {}),
            ...(typeof result.wallTimeSeconds === "number" ? { wallTimeSeconds: result.wallTimeSeconds } : {}),
            ...(typeof result.elapsedSeconds === "number" ? { elapsedSeconds: result.elapsedSeconds } : {}),
            ...(typeof result.loadSeconds === "number" ? { loadSeconds: result.loadSeconds } : {}),
            ...(typeof result.realTimeFactor === "number" ? { realTimeFactor: result.realTimeFactor } : {}),
            ...(typeof result.deterministic === "boolean" ? { deterministic: result.deterministic } : {}),
            ...(typeof result.espeakFallback === "boolean" ? { espeakFallback: result.espeakFallback } : {}),
          };
        };
        if (!guards) return render(1, request.text);
        const voiceKey = `${request.route}:${
          isOpenSpeechRequest(request)
            ? request.route === "indextts" || request.route === "indextts2"
              ? (request.designedVoiceId ?? request.profileId ?? "default")
              : "default"
            : request.route === "kokoro"
              ? (request.voice ?? "af_heart")
              : request.route === "maya2"
                ? (request.voice ?? "Ahana")
                : request.route === "designedVoice"
                  ? request.voiceId
                  : request.profileId
        }`;
        const result = await renderGuardedSpeech({
          spokenText: controls.spokenText,
          settings: guards,
          droppedControls: controls.droppedControls,
          allowedControls: controls.allowedControls,
          referencePitchHz: acceptedPitchByVoice.get(voiceKey) ?? null,
          now,
          render,
        });
        const pitch = acceptedMedianPitch(result.guard);
        if (result.ok && pitch !== null) acceptedPitchByVoice.set(voiceKey, pitch);
        return result;
      });
    },

    async transcribe(config, audio, language, signal, route = "sensevoice") {
      const effectiveConfig = await resolveConfiguredPython(config);
      if (!effectiveConfig.python) throw new Error(NO_PYTHON_MESSAGE);
      const baseEnv = options.baseEnv?.() ?? process.env;
      const modelDir =
        route === "sensevoice"
          ? effectiveConfig.senseVoiceModelPath
          : await resolveOpenSpeechAsrModelDir(route, effectiveConfig, dataRoot(), baseEnv);
      if (!modelDir) {
        const label = route === "sensevoice" ? "SenseVoice" : (openSpeechAsrModelSpec(route)?.name ?? route);
        throw new Error(`model-missing: choose the ${label} folder in Settings → Voice → Local speech models.`);
      }
      return withTempDir(async (dir) => {
        const file = join(dir, `dictation-${randomUUID()}.wav`);
        await writeFile(file, audio, { mode: 0o600 });
        const run = await runCli(
          ["transcribe", "--route", route, "--model-dir", modelDir, "--audio", file, "--language", localSpeechTranscribeLanguage(route, language), "--json"],
          effectiveConfig,
          signal,
        );
        if (run.cancelled || signal.aborted) throw new Error("Transcription was cancelled.");
        if (run.code !== 0) throw new Error(reasonOf(run).message);
        const result = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { text?: unknown };
        return String(result.text ?? "");
      });
    },

    async listKokoroVoices(config) {
      if (!config.kokoroModelPath) return { ok: false, message: "Choose the Kokoro folder first." };
      try {
        const names = await readdir(join(config.kokoroModelPath, "voices"));
        const voices = names
          .filter((name) => name.endsWith(".safetensors"))
          .map((name) => name.slice(0, -".safetensors".length))
          .filter((name) => kokoroVoiceNameSchema.safeParse(name).success)
          .sort();
        return { ok: true, voices };
      } catch {
        return { ok: false, message: `model-missing: the Kokoro folder has no voices/ folder: ${config.kokoroModelPath}` };
      }
    },

    async discoverOpenSpeechModels(config) {
      try {
        const baseEnv = options.baseEnv?.() ?? process.env;
        const discovered = await discoverOpenSpeechInService(config, dataRoot(), baseEnv);
        return { ok: true, ...discovered };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },

    async listProfiles() {
      const run = await runCli(["profile", "list", "--json"], {});
      if (run.code !== 0) return { ok: false, message: reasonOf(run).message };
      try {
        const parsed = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "[]") as unknown[];
        return { ok: true, profiles: parsed.map(profileSummary).filter((entry): entry is VoiceProfileSummary => entry !== null) };
      } catch {
        return { ok: false, message: "orvlet speech profile list returned no result." };
      }
    },

    async createProfile(input) {
      const run = await runCli(
        ["profile", "create", "--name", input.name, "--reference", input.referencePath, "--transcript", input.transcript,
          "--consent", VOICE_PROFILE_CONSENT_STATEMENT, "--source", input.source, "--json"],
        {},
      );
      if (run.code !== 0) return { ok: false, message: reasonOf(run).message };
      const profile = profileSummary(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "null"));
      return profile ? { ok: true, profile } : { ok: false, message: "orvlet speech profile create returned no profile." };
    },

    async deleteProfile(profileId) {
      const run = await runCli(["profile", "delete", profileId], {});
      return run.code === 0 ? { ok: true } : { ok: false, message: reasonOf(run).message };
    },

    ...(() => {
      const designed = createDesignedVoiceMethods(runCli, dataRoot);
      return {
        ...designed,
        async designVoice(config: LocalSpeechConfig, request: VoiceDesignRequest, signal: AbortSignal) {
          return designed.designVoice(await resolveConfiguredPython(config), request, signal);
        },
      };
    })(),
  };
}
