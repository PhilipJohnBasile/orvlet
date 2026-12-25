/** Route registry and request admission for sound creation (specs/sound-timeline.md "Routes"). */
import { SOUND_AMBIENCE_KINDS, SOUND_EFFECT_KINDS, SOUND_MAX_SECONDS, SOUND_MIN_SECONDS, isAmbienceKind, isSoundKind } from "./sound-synth.js";

export const SOUND_PROCEDURAL_ROUTE = "orvlet.procedural-dsp/1";
export const SOUND_EXTERNAL_ROUTE = "external.http-sound-effects/1";
/** Learned local route: OpenMOSS MOSS-SoundEffect (Apache-2.0) run through mlx-audio on this Mac. */
export const SOUND_MODEL_ROUTE = "mlx.moss-soundeffect/1";
export const SOUND_MODEL_ID = "OpenMOSS-Team/MOSS-SoundEffect";
export const SOUND_MODEL_CODEC_ID = "OpenMOSS-Team/MOSS-Audio-Tokenizer";
export const SOUND_MODEL_MIN_SECONDS = 1;
export const SOUND_MODEL_MAX_SECONDS = 20;
/** The model's duration control: about 12.5 audio tokens per second. */
export const SOUND_MODEL_TOKENS_PER_SECOND = 12.5;
export const SOUND_EXTERNAL_CONTRACT = "orvlet.sound-effects/1";

export interface SoundRouteInfo {
  id: string;
  kind: "local" | "external";
  status: "supported" | "requires-selection" | "rejected";
  model: string | null;
  summary: string;
  limits: string;
}

export class SoundRouteError extends Error {}

export function listSoundRoutes(): SoundRouteInfo[] {
  return [
    {
      id: SOUND_PROCEDURAL_ROUTE,
      kind: "local",
      status: "supported",
      model: null,
      summary: "Deterministic signal-processing generator; not a learned model.",
      limits: `effects: ${SOUND_EFFECT_KINDS.join(", ")}; ambience loops: ${SOUND_AMBIENCE_KINDS.join(", ")}; ${SOUND_MIN_SECONDS}-${SOUND_MAX_SECONDS} s; mono 16-bit`,
    },
    {
      id: SOUND_MODEL_ROUTE,
      kind: "local",
      status: "requires-selection",
      model: SOUND_MODEL_ID,
      summary: `Learned text-to-sound model ${SOUND_MODEL_ID} (Apache-2.0, 8B) with codec ${SOUND_MODEL_CODEC_ID}, run locally through mlx-audio in a separate Python process. Needs --prompt, --python (or ORVLET_SOUND_PYTHON), --model-dir and --codec-dir. Weights are never downloaded by Orvlet.`,
      limits: `${SOUND_MODEL_MIN_SECONDS}-${SOUND_MODEL_MAX_SECONDS} s; no loop control (a loop request is refused); output is 24 kHz and is resampled to the project rate with the resampling recorded; not deterministic across machines`,
    },
    {
      id: SOUND_EXTERNAL_ROUTE,
      kind: "external",
      status: "requires-selection",
      model: null,
      summary: `Your endpoint implementing ${SOUND_EXTERNAL_CONTRACT}. Needs --endpoint, --accept-upload and --max-cost-usd. No provider is bundled or verified.`,
      limits: "limits come from the endpoint's declared capabilities",
    },
    {
      id: "runner:<id> | local:tool:<id>",
      kind: "external",
      status: "requires-selection",
      model: null,
      summary: "An audio media tool route from ~/.orvlet/media-routes/v1/routes.json (specs/media-tool-routes.md): a tool on this Mac, or on a runner you own over SSH. A runner route needs --accept-upload (the prompt leaves this Mac).",
      limits: "limits come from the route's declared audio capability; the tool must return mono 16-bit PCM at the project rate",
    },
    {
      id: "local-model:<name>",
      kind: "local",
      status: "rejected",
      model: null,
      summary: "Any other named local model is refused and nothing is substituted; the only qualified learned model is " + SOUND_MODEL_ROUTE + ".",
      limits: "none",
    },
  ];
}

export interface SoundGenerateRequest {
  route: string;
  kind?: string;
  durationSeconds: number;
  loop: boolean;
  seed: number;
}

/** Admission for the learned local route. Throws SoundRouteError. */
export function admitModelRequest(request: { prompt: string | undefined; durationSeconds: number; loop: boolean }): void {
  if (!request.prompt?.trim()) throw new SoundRouteError(`${SOUND_MODEL_ROUTE} needs --prompt (the description of the sound).`);
  if (request.prompt.length > 2000) throw new SoundRouteError("The prompt is longer than 2000 characters.");
  if (!Number.isFinite(request.durationSeconds) || request.durationSeconds < SOUND_MODEL_MIN_SECONDS || request.durationSeconds > SOUND_MODEL_MAX_SECONDS) {
    throw new SoundRouteError(`${SOUND_MODEL_ROUTE} supports ${SOUND_MODEL_MIN_SECONDS} to ${SOUND_MODEL_MAX_SECONDS} seconds.`);
  }
  if (request.loop) throw new SoundRouteError(`${SOUND_MODEL_ROUTE} has no loop control; refusing instead of looping on this side. Use the procedural route for ambience loops.`);
}

/** Admission for the local procedural route. Returns normalized kind or throws SoundRouteError. */
export function admitProceduralRequest(request: SoundGenerateRequest): void {
  const { route, kind, durationSeconds, loop } = request;
  if (route.startsWith("local-model:") || (route !== SOUND_PROCEDURAL_ROUTE && route !== SOUND_EXTERNAL_ROUTE)) {
    const name = route.startsWith("local-model:") ? route.slice("local-model:".length) : route;
    throw new SoundRouteError(`Unsupported local effect model "${name}": that model is not qualified. Nothing was generated or substituted. Supported routes: ${SOUND_PROCEDURAL_ROUTE}, ${SOUND_MODEL_ROUTE}.`);
  }
  if (!kind || !isSoundKind(kind)) {
    throw new SoundRouteError(`Unknown sound kind "${kind ?? ""}". Effects: ${SOUND_EFFECT_KINDS.join(", ")}. Ambience: ${SOUND_AMBIENCE_KINDS.join(", ")}.`);
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds < SOUND_MIN_SECONDS || durationSeconds > SOUND_MAX_SECONDS) {
    throw new SoundRouteError(`Duration must be ${SOUND_MIN_SECONDS} to ${SOUND_MAX_SECONDS} seconds.`);
  }
  if (loop && !isAmbienceKind(kind)) {
    throw new SoundRouteError(`"${kind}" is an effect and has no seamless loop; loopable kinds are ${SOUND_AMBIENCE_KINDS.join(", ")}.`);
  }
  if (!loop && isAmbienceKind(kind)) {
    throw new SoundRouteError(`"${kind}" is generated as a seamless loop; pass --loop.`);
  }
}
