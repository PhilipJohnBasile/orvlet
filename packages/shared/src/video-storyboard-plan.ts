/**
 * Video storyboard story-to-shot planning (specs/video-storyboards-row2643.md, row 2643):
 * model-assisted prompt builder + strict Zod JSON answer parser, plus deterministic local beat
 * splitting bounded to <=120 s (2:00). Pure; no I/O.
 */
import { z } from "zod";
import {
  VIDEO_STORYBOARD_DEFAULT_SHOT_SECONDS,
  VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
  VIDEO_STORYBOARD_MAX_SHOTS,
  VIDEO_STORYBOARD_MAX_STORY_CHARS,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  VIDEO_STORYBOARD_MIN_SHOT_SECONDS,
  roundDurationSeconds,
  storyboardTotalDurationSeconds,
  validateStoryboardShots,
} from "./video-storyboard.js";

export interface PlannedStoryboardShot {
  id: string;
  title: string;
  prompt: string;
  durationSeconds: number;
  cameraNote: string;
  continuityNote: string;
}

export interface StoryPlanOptions {
  targetDurationSeconds?: number;
  maxShotSeconds?: number;
  shotCount?: number;
}

const CAMERA_BEATS = [
  "Wide establishing shot, slow smooth push-in",
  "Medium tracking shot following the main subject",
  "Close-up detail shot holding visual continuity",
  "Reverse medium shot revealing the next reaction",
  "Slow panoramic pan bridging the environment",
  "Pull-back resolving shot settling the scene",
] as const;

export function buildStoryboardPlanMessages(
  story: string,
  options: StoryPlanOptions = {},
): { role: "system" | "user"; content: string }[] {
  const maxTotal = Math.min(
    VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
    Math.max(VIDEO_STORYBOARD_MIN_SHOT_SECONDS, options.targetDurationSeconds ?? 24),
  );
  const maxShot = Math.min(
    VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
    Math.max(VIDEO_STORYBOARD_MIN_SHOT_SECONDS, options.maxShotSeconds ?? 8),
  );
  const shotHint = options.shotCount ? `Plan exactly ${options.shotCount} shots.` : "Plan 3 to 8 sequential shots.";
  const system =
    "You break a one-paragraph story into a sequential video storyboard where each shot starts from the last frame of the previous shot. " +
    `${shotHint} Each shot durationSeconds must be between ${VIDEO_STORYBOARD_MIN_SHOT_SECONDS} and ${maxShot}, and the sum of all durationSeconds must not exceed ${maxTotal} (hard cap ${VIDEO_STORYBOARD_MAX_TOTAL_SECONDS} seconds). ` +
    'Reply ONLY with valid JSON: {"title": string, "shots": [{"title": string, "prompt": string, "durationSeconds": number, "cameraNote": string, "continuityNote": string}]}. ' +
    "Write in English. Keep every concrete detail from the story and describe how each shot flows visually from the previous shot's final frame.";
  return [
    { role: "system", content: system },
    { role: "user", content: `Story: ${story.trim()}` },
  ];
}

const modelShotSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(2000),
  durationSeconds: z
    .number()
    .finite()
    .min(VIDEO_STORYBOARD_MIN_SHOT_SECONDS)
    .max(VIDEO_STORYBOARD_MAX_SHOT_SECONDS),
  cameraNote: z.string().trim().max(300).optional(),
  continuityNote: z.string().trim().max(400).optional(),
});

const modelPlanObjectSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  shots: z.array(modelShotSchema).min(1).max(VIDEO_STORYBOARD_MAX_SHOTS),
});

function extractJsonPayload(raw: string): unknown {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, "")
    .replace(/<think>[\s\S]*$/iu, "")
    .trim();
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)\n?```/iu.exec(stripped);
  const candidate = fenced?.[1]?.trim() ?? stripped;
  const objStart = candidate.indexOf("{");
  const objEnd = candidate.lastIndexOf("}");
  const arrStart = candidate.indexOf("[");
  const arrEnd = candidate.lastIndexOf("]");
  const slices: string[] = [];
  if (objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart)) {
    slices.push(candidate.slice(objStart, objEnd + 1));
  }
  if (arrStart >= 0 && arrEnd > arrStart) {
    slices.push(candidate.slice(arrStart, arrEnd + 1));
  }
  if (objStart >= 0 && objEnd > objStart && arrStart >= 0 && arrStart < objStart) {
    slices.push(candidate.slice(objStart, objEnd + 1));
  }
  for (const slice of slices) {
    try {
      return JSON.parse(slice);
    } catch {
      // try next candidate slice
    }
  }
  return undefined;
}

export type ModelPlanParseResult =
  | { ok: true; title?: string; shots: PlannedStoryboardShot[] }
  | { ok: false; reason: string };

/** Strictly parses and validates untrusted model JSON output against storyboard schema and <=120 s cap. */
export function parseModelStoryboardPlan(raw: string, options: StoryPlanOptions = {}): ModelPlanParseResult {
  const payload = extractJsonPayload(raw);
  if (payload === undefined) {
    return { ok: false, reason: "The planner model did not return readable JSON." };
  }
  const normalized = Array.isArray(payload) ? { shots: payload } : payload;
  const parsed = modelPlanObjectSchema.safeParse(normalized);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      reason: `The planner model returned an invalid storyboard plan (${first?.path.join(".") || "root"}: ${first?.message ?? "invalid"}).`,
    };
  }
  const maxShot = Math.min(
    VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
    options.maxShotSeconds ?? VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
  );
  const shots: PlannedStoryboardShot[] = parsed.data.shots.map((item, index) => ({
    id: `shot-${index + 1}`,
    title: item.title?.trim() || `Shot ${index + 1}`,
    prompt: item.prompt.trim(),
    durationSeconds: roundDurationSeconds(item.durationSeconds),
    cameraNote: item.cameraNote?.trim() || CAMERA_BEATS[index % CAMERA_BEATS.length]!,
    continuityNote:
      item.continuityNote?.trim() ||
      (index === 0 ? "Opening shot of the storyboard." : `Starts from the final frame of Shot ${index}.`),
  }));
  const issues = validateStoryboardShots(shots, {
    maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
    maxShotSeconds: maxShot,
  });
  if (issues.length > 0) {
    return { ok: false, reason: issues[0]!.message };
  }
  return {
    ok: true,
    ...(parsed.data.title ? { title: parsed.data.title } : {}),
    shots,
  };
}

function splitStoryBeats(story: string, requestedCount?: number): string[] {
  const cleaned = story.replace(/\s+/gu, " ").trim();
  if (!cleaned) return [];
  let parts = cleaned
    .split(/(?<=[.!?])\s+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length < 2) {
    const clauses = cleaned
      .split(/\s*(?:;|—|--|\b(?:and then|then|before|while|until)\b)\s*/iu)
      .map((part) => part.replace(/^[,.\s]+|[,.\s]+$/gu, "").trim())
      .filter((part) => part.length >= 6);
    if (clauses.length >= 2) parts = clauses;
  }

  if (parts.length < 2) {
    const commaParts = cleaned
      .split(/,\s+/u)
      .map((part) => part.trim())
      .filter((part) => part.length >= 10);
    if (commaParts.length >= 2) parts = commaParts;
  }

  if (parts.length === 1) {
    const core = parts[0]!.replace(/[.!?]+$/u, "");
    parts = [
      `Opening establishing view: ${core}.`,
      `Closer motion beat continuing the action: ${core}.`,
      `Closing visual beat resolving the scene: ${core}.`,
    ];
  }

  const targetCount = requestedCount
    ? Math.max(1, Math.min(VIDEO_STORYBOARD_MAX_SHOTS, requestedCount))
    : Math.min(VIDEO_STORYBOARD_MAX_SHOTS, parts.length);

  if (parts.length > targetCount) {
    const merged: string[] = [];
    const step = parts.length / targetCount;
    for (let i = 0; i < targetCount; i += 1) {
      const start = Math.floor(i * step);
      const end = i === targetCount - 1 ? parts.length : Math.floor((i + 1) * step);
      merged.push(parts.slice(start, Math.max(start + 1, end)).join(" "));
    }
    return merged;
  }

  if (parts.length < targetCount) {
    const expanded = [...parts];
    let cursor = 0;
    while (expanded.length < targetCount) {
      const source = parts[cursor % parts.length]!.replace(/[.!?]+$/u, "");
      expanded.push(`Continuation beat ${expanded.length + 1}: ${source}.`);
      cursor += 1;
    }
    return expanded;
  }

  return parts;
}

function summarizeShotTitle(beat: string, index: number): string {
  const words = beat
    .replace(/^[^a-zA-Z0-9]+/u, "")
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 5)
    .join(" ")
    .replace(/[,:;.-]+$/u, "");
  return words ? `Shot ${index + 1}: ${words}` : `Shot ${index + 1}`;
}

/** Deterministic offline story-to-shot planner guaranteed to sum to <=120 s (2:00). */
export function planStoryDeterministic(
  story: string,
  options: StoryPlanOptions = {},
): { title: string; shots: PlannedStoryboardShot[] } {
  const cleaned = story.replace(/\s+/gu, " ").trim();
  if (!cleaned || cleaned.length > VIDEO_STORYBOARD_MAX_STORY_CHARS) {
    throw new Error(`A story must be 1 to ${VIDEO_STORYBOARD_MAX_STORY_CHARS} characters.`);
  }
  const maxShot = Math.min(
    VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
    Math.max(VIDEO_STORYBOARD_MIN_SHOT_SECONDS, options.maxShotSeconds ?? VIDEO_STORYBOARD_MAX_SHOT_SECONDS),
  );
  const requestedBudget = options.targetDurationSeconds
    ? Math.min(VIDEO_STORYBOARD_MAX_TOTAL_SECONDS, Math.max(VIDEO_STORYBOARD_MIN_SHOT_SECONDS, options.targetDurationSeconds))
    : undefined;
  const maxAllowedShots = Math.min(
    VIDEO_STORYBOARD_MAX_SHOTS,
    Math.max(1, Math.floor((requestedBudget ?? VIDEO_STORYBOARD_MAX_TOTAL_SECONDS) / VIDEO_STORYBOARD_MIN_SHOT_SECONDS)),
  );
  const requestedCount = options.shotCount ? Math.min(options.shotCount, maxAllowedShots) : undefined;
  const beats = splitStoryBeats(cleaned, requestedCount).slice(0, maxAllowedShots);

  const defaultTotal = Math.min(
    VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
    beats.length * Math.min(VIDEO_STORYBOARD_DEFAULT_SHOT_SECONDS, maxShot),
  );
  const totalBudget = Math.min(
    VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
    requestedBudget ?? defaultTotal,
    beats.length * maxShot,
  );
  const baseDuration = Math.max(
    VIDEO_STORYBOARD_MIN_SHOT_SECONDS,
    Math.min(maxShot, Math.floor((totalBudget / beats.length) * 2) / 2),
  );
  const durations = beats.map(() => baseDuration);
  let remaining = roundDurationSeconds(
    totalBudget - storyboardTotalDurationSeconds(durations.map((durationSeconds) => ({ durationSeconds }))),
  );
  for (let i = 0; i < durations.length && remaining >= 0.5; i += 1) {
    const room = roundDurationSeconds(maxShot - durations[i]!);
    if (room >= 0.5) {
      const add = Math.min(room, remaining >= 1 ? 1 : 0.5);
      durations[i] = roundDurationSeconds(durations[i]! + add);
      remaining = roundDurationSeconds(remaining - add);
    }
  }

  const shots: PlannedStoryboardShot[] = beats.map((beat, index) => {
    const cameraNote = CAMERA_BEATS[index % CAMERA_BEATS.length]!;
    const continuityNote =
      index === 0
        ? "Opening shot establishing subject, lighting and framing."
        : `Continue seamlessly from the final frame of Shot ${index}, preserving subject identity and lighting.`;
    return {
      id: `shot-${index + 1}`,
      title: summarizeShotTitle(beat, index),
      prompt: `${beat} ${cameraNote}.`.slice(0, 2000),
      durationSeconds: durations[index]!,
      cameraNote,
      continuityNote,
    };
  });

  const headline = cleaned.split(/\s+/u).slice(0, 6).join(" ").replace(/[,:;!?.-]+$/u, "");
  return {
    title: headline ? `Storyboard: ${headline}` : "Untitled storyboard",
    shots,
  };
}
