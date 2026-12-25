// `orvlet speech voice …` (specs/local-speech-routes.md, "Designed voices (row 1636)"): describe a
// voice in words, hear preview samples made by a local Qwen3-TTS VoiceDesign model, keep one as a
// named voice, rename or delete it. Spoken replies use the kept sample with the Base model
// (`say --route qwen3-tts-clone --designed-voice <id>`). Nothing is uploaded or downloaded.
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { HelperEvent } from "../audio/routes.js";
import {
  checkDescription,
  commitPreview,
  deleteDesignedVoice,
  describeSample,
  designedVoicesRoot,
  discardPreview,
  listDesignedVoices,
  listPreviews,
  MAX_PREVIEW_SAMPLES,
  renameDesignedVoice,
  saveDesignedVoice,
  stagePreview,
  type VoicePreview,
} from "./designed-voices.js";
import { SpeechCommandError, voiceProfilesRoot } from "./profiles.js";
import { checkModelFolder, speechRoute, type SpeechRoute } from "./routes.js";

/** The sentence previews speak when no --text is given (about 4 s with Qwen3-TTS). */
export const DEFAULT_PREVIEW_TEXT = "Hello. This is how I sound when I read a reply to you on this Mac.";
const MAX_PREVIEW_TEXT_CHARS = 300;

type Values = Record<string, string | boolean | undefined>;

export function designedVoicesRootFor(env: NodeJS.ProcessEnv): string {
  // The same data root as voice profiles (`$ORVLET_STORAGE_DIR` or `~/.orvlet`).
  return designedVoicesRoot(dirname(voiceProfilesRoot(env)));
}

function text(values: Values, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function need(values: Values, key: string): string {
  const value = text(values, key);
  if (value === undefined || value.trim().length === 0) throw new SpeechCommandError(`--${key} is required.`, 2);
  return value;
}

function integer(values: Values, key: string, fallback: number, low: number, high: number): number {
  const raw = text(values, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < low || value > high) throw new SpeechCommandError(`--${key} must be a whole number from ${low} to ${high}.`, 2);
  return value;
}

export interface VoiceCommandInput {
  ctx: RunContext;
  action: string | undefined;
  id: string | undefined;
  values: Values;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  helperSha256: string;
  runHelper(python: string, args: string[], signal: AbortSignal): Promise<HelperEvent[]>;
  pythonFor(values: never, env: NodeJS.ProcessEnv, route: SpeechRoute): string;
}

function print(ctx: RunContext, line: string): void {
  ctx.stdout.write(`${line}\n`);
}

async function design(input: VoiceCommandInput, root: string): Promise<VoicePreview> {
  const { values, cwd, env } = input;
  const route = speechRoute("qwen3-tts-design", "design");
  const description = checkDescription(text(values, "description"));
  const previewText = (text(values, "text") ?? DEFAULT_PREVIEW_TEXT).replace(/\s+/gu, " ").trim();
  if (!previewText || [...previewText].length > MAX_PREVIEW_TEXT_CHARS) {
    throw new SpeechCommandError(`--text takes a preview sentence of at most ${MAX_PREVIEW_TEXT_CHARS} characters.`, 2);
  }
  const count = integer(values, "samples", 2, 1, MAX_PREVIEW_SAMPLES);
  const firstSeed = integer(values, "seed", 1, 0, 2_147_483_647 - MAX_PREVIEW_SAMPLES);
  const seeds = Array.from({ length: count }, (_, index) => firstSeed + index);
  const modelDir = text(values, "model-dir") ? resolve(cwd, text(values, "model-dir") as string) : undefined;
  // The model folder is checked before anything is written or started.
  await checkModelFolder(route, modelDir);
  const python = input.pythonFor(values as never, env, route);
  const staged = await stagePreview(root);
  try {
    const events = await input.runHelper(
      python,
      ["--task", route.helperTask, "--model-dir", modelDir as string, "--text", previewText, "--description", description, "--out-dir", staged.dir, "--seeds", seeds.join(",")],
      input.signal,
    );
    const start = events.find((event) => event.event === "start");
    const written = events.filter((event) => event.event === "sample");
    if (!events.some((event) => event.event === "done") || written.length !== count) {
      throw new SpeechCommandError("The design helper finished without writing every sample.");
    }
    const samples = [];
    for (const [offset, seed] of seeds.entries()) samples.push(await describeSample(`${staged.dir}/sample-${offset + 1}.wav`, offset + 1, seed));
    const preview: VoicePreview = {
      format: "orvlet.designed-voice-preview",
      version: 1,
      id: staged.id,
      createdAt: new Date().toISOString(),
      description,
      text: previewText,
      design: {
        route: "qwen3-tts-design",
        model: route.modelLabel,
        licence: route.licence,
        weightsSha256: String(start?.weightsSha256 ?? ""),
        helperSha256: input.helperSha256,
      },
      samples,
    };
    await commitPreview(root, staged.dir, preview);
    return preview;
  } catch (error) {
    await rm(staged.dir, { recursive: true, force: true });
    throw error;
  }
}

export async function cmdVoice(input: VoiceCommandInput): Promise<number> {
  const { ctx, action, id, values, env } = input;
  const root = designedVoicesRootFor(env);
  const json = values.json === true;
  switch (action) {
    case "design": {
      const preview = await design(input, root);
      if (json) print(ctx, JSON.stringify({ ...preview, folder: `${root}/previews/${preview.id}` }));
      else {
        print(ctx, `Preview ${preview.id}: ${preview.samples.length} sample(s) of "${preview.description}".`);
        for (const sample of preview.samples) print(ctx, `  sample ${sample.index}\t${sample.seconds.toFixed(2)} s\t${root}/previews/${preview.id}/${sample.file}`);
        print(ctx, `Keep one with: orvlet speech voice save --preview ${preview.id} --sample <n> --name <name>`);
      }
      return 0;
    }
    case "save": {
      const voice = await saveDesignedVoice({
        root,
        previewId: need(values, "preview"),
        sample: integer(values, "sample", 0, 1, MAX_PREVIEW_SAMPLES),
        name: need(values, "name"),
      });
      if (json) print(ctx, JSON.stringify(voice));
      else print(ctx, `Saved designed voice ${voice.id} (${voice.name}).`);
      return 0;
    }
    case "list": {
      const voices = await listDesignedVoices(root);
      if (json) print(ctx, JSON.stringify(voices));
      else if (voices.length === 0) print(ctx, "No designed voices.");
      else for (const voice of voices) print(ctx, `${voice.id}\t${voice.name}\t${voice.description}`);
      return 0;
    }
    case "previews": {
      const previews = await listPreviews(root);
      if (json) print(ctx, JSON.stringify(previews));
      else if (previews.length === 0) print(ctx, "No voice previews.");
      else for (const preview of previews) print(ctx, `${preview.id}\t${preview.samples.length} sample(s)\t${preview.description}`);
      return 0;
    }
    case "rename": {
      if (!id) throw new SpeechCommandError("voice rename needs a designed voice id.", 2);
      const voice = await renameDesignedVoice(root, id, need(values, "name"));
      if (json) print(ctx, JSON.stringify(voice));
      else print(ctx, `Renamed designed voice ${voice.id} to ${voice.name}.`);
      return 0;
    }
    case "delete": {
      if (!id) throw new SpeechCommandError("voice delete needs a designed voice id.", 2);
      await deleteDesignedVoice(root, id);
      print(ctx, `Deleted designed voice ${id} and its clip.`);
      return 0;
    }
    case "discard": {
      if (!id) throw new SpeechCommandError("voice discard needs a preview id.", 2);
      await discardPreview(root, id);
      print(ctx, `Discarded voice preview ${id} and its samples.`);
      return 0;
    }
    default:
      throw new SpeechCommandError(`Unknown voice action: ${action ?? "(none)"}. Use design, save, list, previews, rename, delete or discard.`, 2);
  }
}
