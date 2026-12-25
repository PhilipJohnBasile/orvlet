// `orvlet speech` (specs/local-speech-routes.md): local text to speech (Kokoro and open MLX models),
// local speech to text (SenseVoice) and consented reference-voice profiles synthesized with Qwen3-TTS Base
// or IndexTTS/IndexTTS2, all on this Mac through the user's own Python with mlx-audio. Usage errors exit 2, failures 1.
import { MAYA2_PORT_SOURCE } from "./maya2-source.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { runHelper, type HelperEvent } from "../audio/routes.js";
import { SPEECH_HELPER_SOURCE } from "./helper-source.js";
import { buildDiscoveredRoutes, parseSamplingFlags, resolveSayTarget } from "./say-target.js";
import {
  createVoiceProfile,
  deleteVoiceProfile,
  listVoiceProfiles,
  loadVoiceProfile,
  SpeechCommandError,
  VOICE_CONSENT_STATEMENT,
  voiceProfilesRoot,
  type VoiceProfile,
} from "./profiles.js";
import { checkModelFolder, speechRoute, type SpeechRoute } from "./routes.js";
import { cmdVoice, designedVoicesRootFor } from "./designed-voice-command.js";
import { loadDesignedVoice, type DesignedVoice } from "./designed-voices.js";

const USAGE = `Usage: orvlet speech <subcommand> [options]

  routes [--models-dir <dir>] [--discover] [--json]   list local speech routes and discovered checkpoints
  say --route <kokoro|voxcpm2|indextts|indextts2|zonos2|fish-s2-pro|qwen3-tts-clone|maya2-native|auto>
      [--model-dir <dir>] [--models-dir <dir>] --text <text> --out <file.wav>
      [--voice <name>] [--profile <id> | --designed-voice <id>] [--speed n]
      [--temperature <0..2>] [--seed <n>] [--deterministic] [--python <exe>] [--json]
      [--language as|bn|en|gu|hi|kn|ml|mr|or|pa|ta|te]   maya2-native only (default hi)
  transcribe --route <sensevoice|granite-speech5|phonon2|ming3-asr> --model-dir <dir> --audio <file.wav>
      [--language <code>] [--python <exe>] [--json]   transcribe a recording with a local ASR route;
      --language is auto|en|zh|ja|ko|yue for sensevoice and ming3-asr, auto|en|fr|de|es|it|pt for phonon2,
      auto or a 2-3 letter ISO-639 code for granite-speech5
  profile create --name <text> --reference <clip.wav> --transcript <exact words>
      --consent "<statement>" [--source file|recording] [--json]
  profile list [--json]
  profile delete <id>
  voice design --description <words> --model-dir <VoiceDesign dir> [--text <preview sentence>]
      [--samples 1-4] [--seed n] [--python <exe>] [--json]   make preview samples of a described voice
  voice save --preview <id> --sample <n> --name <text> [--json]   keep one sample as a named voice
  voice list [--json] | voice previews [--json] | voice rename <id> --name <text>
  voice delete <id> | voice discard <preview id>

Voice profiles need the speaker's consent, given as exactly:
  --consent "${VOICE_CONSENT_STATEMENT}"
Profiles stay under the Orvlet data root (voice-profiles/) and are never uploaded. Models run in a
local Python (--python or ORVLET_AUDIO_PYTHON) with mlx-audio from a local --model-dir or configured
model folder; nothing is downloaded and the helper refuses every non-loopback network connection.
See specs/local-speech-routes.md.`;

const OPTIONS = {
  route: { type: "string" },
  "model-dir": { type: "string" },
  "models-dir": { type: "string" },
  discover: { type: "boolean" },
  python: { type: "string" },
  voice: { type: "string" },
  text: { type: "string" },
  out: { type: "string" },
  speed: { type: "string" },
  temperature: { type: "string" },
  deterministic: { type: "boolean" },
  profile: { type: "string" },
  audio: { type: "string" },
  language: { type: "string" },
  name: { type: "string" },
  reference: { type: "string" },
  transcript: { type: "string" },
  consent: { type: "string" },
  source: { type: "string" },
  "designed-voice": { type: "string" },
  description: { type: "string" },
  samples: { type: "string" },
  seed: { type: "string" },
  preview: { type: "string" },
  sample: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

const HELPER_SHA256 = createHash("sha256").update(SPEECH_HELPER_SOURCE).digest("hex");
const MAX_TEXT_CHARS = 2_000;

function required(values: Values, key: keyof typeof OPTIONS): string {
  const value = values[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new SpeechCommandError(`--${key} is required.`, 2);
  return value;
}

function print(ctx: RunContext, text: string): void {
  ctx.stdout.write(`${text}\n`);
}

function speechText(values: Values): string {
  const text = required(values, "text").trim();
  if ([...text].length > MAX_TEXT_CHARS) throw new SpeechCommandError(`--text takes at most ${MAX_TEXT_CHARS} characters.`, 2);
  return text;
}

function pythonFor(values: Values, env: NodeJS.ProcessEnv, route: SpeechRoute): string {
  const python = values.python ?? env.ORVLET_AUDIO_PYTHON;
  if (!python) throw new SpeechCommandError(`Set --python or ORVLET_AUDIO_PYTHON to a Python with ${route.needs} installed.`, 2);
  return python;
}

/** Runs one helper task; the helper's own error event names the reason when it fails. */
async function runSpeechHelper(python: string, args: string[], signal: AbortSignal): Promise<HelperEvent[]> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-speech-"));
  const helper = join(dir, "speech_helper.py");
  let failure: HelperEvent | undefined;
  try {
    await writeFile(helper, SPEECH_HELPER_SOURCE, { mode: 0o600 });
    await writeFile(join(dir, "maya2_mlx.py"), MAYA2_PORT_SOURCE, { mode: 0o600 });
    const run = await runHelper({
      python,
      args: ["-I", helper, ...args],
      signal,
      onEvent: (event) => {
        if (event.event === "error") failure = event;
      },
    }).catch((error: unknown) => {
      if (failure) throw new SpeechCommandError(`${String(failure.code)}: ${String(failure.message)}`, 1, String(failure.code));
      throw new SpeechCommandError(error instanceof Error ? error.message : String(error));
    });
    if (run.cancelled) throw new SpeechCommandError("Cancelled; no audio was kept.", 1, "cancelled");
    return run.events;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function outputPath(values: Values, cwd: string): Promise<string> {
  const out = resolve(cwd, required(values, "out"));
  if (!out.endsWith(".wav")) throw new SpeechCommandError("--out must name a .wav file.", 2);
  if (await stat(out).catch(() => null)) throw new SpeechCommandError(`${out} already exists; choose another --out.`, 1);
  return out;
}

async function cmdRoutes(ctx: RunContext, values: Values, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const routes = await buildDiscoveredRoutes(values, cwd, env);
  if (values.json) {
    print(ctx, JSON.stringify(routes));
    return 0;
  }
  for (const route of routes) {
    const disc = route.discovered;
    const status = disc
      ? disc.installed
        ? `installed (${disc.architecture}, ${disc.sampleRate} Hz, fit: ${disc.memoryFit.level}${disc.dependencyReady ? "" : `, missing: ${disc.missingDependencies.join("; ")}`}) at ${disc.modelDir}`
        : `not installed (fit estimate: ${disc.memoryFit.level})`
      : "";
    print(ctx, `${route.id}\t${route.task}\t${route.modelLabel}\t${route.licence}${status ? `\t${status}` : ""}`);
  }
  return 0;
}

async function cmdSay(ctx: RunContext, values: Values, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number> {
  const { route, modelDir, discovered } = await resolveSayTarget(values, cwd, env);
  const text = speechText(values);
  const sampling = parseSamplingFlags(values);
  let profile: VoiceProfile | null = null;
  let designed: DesignedVoice | null = null;
  let referencePath: string | null = null;
  let referenceText = "";
  if (route.reference) {
    if ((values.profile === undefined) === (values["designed-voice"] === undefined)) {
      throw new SpeechCommandError(`--route ${route.id} needs either --profile or --designed-voice.`, 2);
    }
    if (values["designed-voice"] !== undefined) {
      const loaded = await loadDesignedVoice(designedVoicesRootFor(env), values["designed-voice"]);
      designed = loaded.voice;
      referencePath = loaded.referencePath;
      referenceText = designed.reference.transcript;
    } else {
      const loaded = await loadVoiceProfile(voiceProfilesRoot(env), required(values, "profile"));
      profile = loaded.profile;
      referencePath = loaded.referencePath;
      referenceText = profile.reference.transcript;
    }
  } else if (values.profile !== undefined || values["designed-voice"] !== undefined) {
    throw new SpeechCommandError("--profile and --designed-voice are used only by routes that clone a reference voice.", 2);
  }
  await checkModelFolder(route, modelDir);
  const out = await outputPath(values, cwd);
  const python = pythonFor(values, env, route);
  const args = ["--task", route.helperTask, "--model-dir", modelDir as string, "--text", text, "--out", out];
  if (sampling.temperature !== undefined) args.push("--temperature", String(sampling.temperature));
  if (sampling.seed !== undefined) args.push("--seed", String(sampling.seed));
  if (route.id === "kokoro") {
    const voice = required(values, "voice");
    if (!/^[a-z]{2}_[a-z0-9]{1,24}$/u.test(voice)) throw new SpeechCommandError(`--voice must be a Kokoro voice name such as af_heart, got "${voice}".`, 2);
    const voiceFile = join(modelDir as string, "voices", `${voice}.safetensors`);
    if (!(await stat(voiceFile).catch(() => null))?.isFile()) {
      throw new SpeechCommandError(`model-missing: the Kokoro folder has no voice ${voice} (voices/${voice}.safetensors).`, 1, "model-missing");
    }
    const speed = values.speed === undefined ? 1 : Number(values.speed);
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new SpeechCommandError("--speed must be between 0.5 and 2.", 2);
    args.push("--voice-file", voiceFile, "--speed", String(speed), "--lang-code", voice.startsWith("b") ? "b" : "a");
  } else if (route.id === "maya2-native") {
    const voice = values.voice ?? "Ahana";
    const language = values.language ?? "hi";
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(voice)) throw new SpeechCommandError(`--voice must be a Maya 2 voice name such as Ahana, got "${voice}".`, 2);
    if (!["as", "bn", "en", "gu", "hi", "kn", "ml", "mr", "or", "pa", "ta", "te"].includes(language)) {
      throw new SpeechCommandError("--language must be one of as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te for the maya2-native route.", 2);
    }
    args.push("--maya-voice", voice, "--maya-lang", language, ...(sampling.seed !== undefined ? ["--maya-seed", String(sampling.seed)] : []));
  } else if (route.reference) {
    args.push("--ref-audio", referencePath as string, "--ref-text", referenceText);
  }
  const wallStartedAt = performance.now();
  let events: HelperEvent[];
  try {
    events = await runSpeechHelper(python, args, signal);
  } finally {
    await rm(`${out}.part`, { force: true });
  }
  const wallTimeSeconds = (performance.now() - wallStartedAt) / 1000;
  const start = events.find((event) => event.event === "start");
  const done = events.find((event) => event.event === "done");
  if (!done || !(await stat(out).catch(() => null))?.isFile()) {
    await rm(out, { force: true });
    throw new SpeechCommandError("The helper finished without writing audio.");
  }
  const wavBytes = await readFile(out);
  const wavSha256 = createHash("sha256").update(wavBytes).digest("hex");
  const seconds = Number(done.seconds);
  const elapsedSeconds = typeof done.elapsed === "number" ? done.elapsed : wallTimeSeconds;
  const loadSeconds = typeof done.loadSeconds === "number" ? done.loadSeconds : undefined;
  const realTimeFactor = elapsedSeconds / Math.max(seconds, 1e-6);
  const architecture = typeof done.architecture === "string" && done.architecture ? done.architecture : discovered?.architecture;
  const licence = discovered?.license.name ?? route.licence;
  const result = {
    route: route.id,
    ...(architecture ? { architecture } : {}),
    model: route.modelLabel,
    licence,
    modelDir,
    weightsSha256: String(start?.weightsSha256 ?? ""),
    helperSha256: HELPER_SHA256,
    out,
    wavSha256,
    sampleRate: Number(done.sampleRate),
    seconds,
    audioDurationSeconds: seconds,
    wallTimeSeconds,
    elapsedSeconds,
    ...(loadSeconds !== undefined ? { loadSeconds } : {}),
    realTimeFactor,
    deterministic: done.deterministic === true || sampling.deterministic,
    ...(sampling.temperature !== undefined ? { temperature: sampling.temperature } : {}),
    ...(sampling.seed !== undefined ? { seed: sampling.seed } : {}),
    ...(route.id === "kokoro" ? { espeakFallback: done.espeakFallback === true } : {}),
    ...(profile
      ? { profile: { id: profile.id, name: profile.name, referenceSha256: profile.reference.sha256, consent: profile.consent } }
      : designed
        ? { designedVoice: { id: designed.id, name: designed.name, description: designed.description, referenceSha256: designed.reference.sha256 } }
        : { voice: values.voice }),
  };
  if (values.json) print(ctx, JSON.stringify(result));
  else {
    print(
      ctx,
      `Wrote ${out} (${result.seconds.toFixed(2)} s at ${result.sampleRate} Hz, wall ${result.wallTimeSeconds.toFixed(2)} s, RTF ${result.realTimeFactor.toFixed(2)}, sha256 ${result.wavSha256.slice(0, 12)}) with ${route.id}${
        profile ? ` in voice profile ${profile.name}` : designed ? ` in designed voice ${designed.name}` : ""
      }.`,
    );
  }
  return 0;
}

const SENSEVOICE_AND_MING_LANGUAGES = new Set(["auto", "en", "zh", "ja", "ko", "yue"]);
const PHONON2_LANGUAGES = new Set(["auto", "en", "fr", "de", "es", "it", "pt"]);

function validateTranscribeLanguage(routeId: string, raw: string | undefined): string {
  const language = (raw ?? "auto").trim().toLowerCase();
  if (!language) {
    throw new SpeechCommandError(`--language for ${routeId} cannot be empty.`, 2);
  }
  if (routeId === "phonon2") {
    if (!PHONON2_LANGUAGES.has(language)) {
      throw new SpeechCommandError("--language for phonon2 must be auto, en, fr, de, es, it or pt.", 2);
    }
    return language;
  }
  if (routeId === "granite-speech5") {
    if (language !== "auto" && !/^[a-z]{2,3}$/u.test(language)) {
      throw new SpeechCommandError("--language for granite-speech5 must be auto or a 2-3 letter ISO-639 language code.", 2);
    }
    return language;
  }
  if (!SENSEVOICE_AND_MING_LANGUAGES.has(language)) {
    throw new SpeechCommandError(`--language for ${routeId} must be auto, en, zh, ja, ko or yue.`, 2);
  }
  return language;
}

async function cmdTranscribe(ctx: RunContext, values: Values, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number> {
  const route = speechRoute(required(values, "route"), "transcribe");
  const modelDir = values["model-dir"] ? resolve(cwd, values["model-dir"]) : undefined;
  await checkModelFolder(route, modelDir);
  const audio = resolve(cwd, required(values, "audio"));
  if (!(await stat(audio).catch(() => null))?.isFile()) throw new SpeechCommandError(`The recording does not exist: ${audio}`);
  const language = validateTranscribeLanguage(route.id, values.language);
  const python = pythonFor(values, env, route);
  const events = await runSpeechHelper(python, ["--task", route.helperTask, "--model-dir", modelDir as string, "--audio", audio, "--language", language], signal);
  const transcript = events.find((event) => event.event === "transcript");
  if (!transcript) throw new SpeechCommandError("The helper finished without a transcript.");
  const start = events.find((event) => event.event === "start");
  const result = {
    route: route.id,
    model: route.modelLabel,
    licence: route.licence,
    weightsSha256: String(start?.weightsSha256 ?? ""),
    helperSha256: HELPER_SHA256,
    text: String(transcript.text ?? ""),
    ...(typeof transcript.elapsed === "number" ? { elapsedSeconds: transcript.elapsed } : {}),
    language: String(transcript.language ?? ""),
    emotion: String(transcript.emotion ?? ""),
    audioEvent: String(transcript.audioEvent ?? ""),
  };
  if (values.json) print(ctx, JSON.stringify(result));
  else print(ctx, result.text);
  return 0;
}

async function cmdProfile(ctx: RunContext, action: string | undefined, id: string | undefined, values: Values, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const root = voiceProfilesRoot(env);
  switch (action) {
    case "create": {
      const profile = await createVoiceProfile({
        root,
        name: required(values, "name"),
        referencePath: resolve(cwd, required(values, "reference")),
        transcript: required(values, "transcript"),
        consent: values.consent,
        source: values.source,
      });
      if (values.json) print(ctx, JSON.stringify(profile));
      else print(ctx, `Created voice profile ${profile.id} (${profile.name}, ${profile.reference.seconds.toFixed(2)} s reference, consent recorded ${profile.consent.givenAt}).`);
      return 0;
    }
    case "list": {
      const profiles = await listVoiceProfiles(root);
      if (values.json) print(ctx, JSON.stringify(profiles));
      else if (profiles.length === 0) print(ctx, "No voice profiles.");
      else for (const profile of profiles) print(ctx, `${profile.id}\t${profile.name}\t${profile.reference.seconds.toFixed(2)} s\tconsent ${profile.consent.source} ${profile.consent.givenAt}`);
      return 0;
    }
    case "delete": {
      if (!id) throw new SpeechCommandError("profile delete needs a profile id.", 2);
      await deleteVoiceProfile(root, id);
      print(ctx, `Deleted voice profile ${id} and its reference clip.`);
      return 0;
    }
    default:
      throw new SpeechCommandError(`Unknown profile action: ${action ?? "(none)"}. Use create, list or delete.`, 2);
  }
}

export async function runSpeechCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = (deps.cwd ?? process.cwd)();
  const abort = new AbortController();
  const onSignal = (): void => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
    const [subcommand, first, second] = parsed.positionals;
    const { values } = parsed;
    if (values.help || subcommand === undefined || subcommand === "help") {
      print(ctx, USAGE);
      return 0;
    }
    switch (subcommand) {
      case "routes":
        return await cmdRoutes(ctx, values, cwd, env);
      case "say":
        return await cmdSay(ctx, values, cwd, env, abort.signal);
      case "transcribe":
        return await cmdTranscribe(ctx, values, cwd, env, abort.signal);
      case "profile":
        return await cmdProfile(ctx, first, second, values, cwd, env);
      case "voice":
        return await cmdVoice({ ctx, action: first, id: second, values, cwd, env, signal: abort.signal, helperSha256: HELPER_SHA256, runHelper: runSpeechHelper, pythonFor });
      default:
        throw new SpeechCommandError(`Unknown speech subcommand: ${subcommand}`, 2);
    }
  } catch (error) {
    if (error instanceof SpeechCommandError) {
      ctx.stderr.write(`${error.message}\n${error.exitCode === 2 ? `\n${USAGE}\n` : ""}`);
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n\n${USAGE}\n`);
    return 2;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
