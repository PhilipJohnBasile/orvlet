// Skeletal-animation generation from a user-placed motion model (specs/motion-generation-row1454.md).
// Pure: manifest admission, deterministic fixture-engine generation, BVH export and BVH parsing.
// Orvlet downloads nothing; with no model placed there is no generation at all.
import { z } from "zod";

export const MOTION_MODEL_MANIFEST_NAME = "motion-model.json";
export const MOTION_MODEL_FORMAT = "orvlet-motion-fixture-v1";
/** A user-placed model run through its own local program (spec "Placed model runtimes"). */
export const MOTION_RUNTIME_FORMAT = "orvlet-motion-runtime-v1";
export const MOTION_MAX_JOINTS = 256;
export const MOTION_MAX_DURATION_SECONDS = 60;

const vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);

export const motionJointSchema = z
  .object({
    name: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_]+$/u, { message: "joint names use letters, digits and _" }),
    parent: z.string().trim().min(1).max(64).nullable(),
    offset: vec3,
    /** Fixture-engine weights double: swing amplitude in degrees for this joint's curves. */
    amplitudeDeg: z.number().finite().min(0).max(180).default(10),
  })
  .strict();
export type MotionJoint = z.infer<typeof motionJointSchema>;

const manifestFields = {
  name: z.string().trim().min(1).max(120),
  /** The licence the user holds for the placed model; required and shown with every result. */
  license: z.string().trim().min(1).max(200),
  fps: z.number().finite().min(1).max(240),
  joints: z.array(motionJointSchema).min(1).max(MOTION_MAX_JOINTS),
};

export const motionModelManifestSchema = z.discriminatedUnion("format", [
  z.object({ format: z.literal(MOTION_MODEL_FORMAT), ...manifestFields }).strict(),
  z
    .object({
      format: z.literal(MOTION_RUNTIME_FORMAT),
      ...manifestFields,
      /** The placed model's own program, inside the manifest's folder; Orvlet ships none. */
      runtime: z
        .object({
          command: z.string().trim().min(1).max(1024),
          args: z.array(z.string().max(1024)).max(32).default([]),
        })
        .strict(),
    })
    .strict(),
]);
export type MotionModelManifest = z.infer<typeof motionModelManifestSchema>;
export type MotionRuntimeManifest = Extract<MotionModelManifest, { format: typeof MOTION_RUNTIME_FORMAT }>;

/** Channels per frame: root position plus three rotations per joint (BVH order). */
export function motionChannelCount(model: Pick<MotionModelManifest, "joints">): number {
  return 3 + model.joints.length * 3;
}

/** Frames for a duration at the model's rate (at least one). */
export function motionFrameCount(model: Pick<MotionModelManifest, "fps">, durationSeconds: number): number {
  return Math.max(1, Math.round(durationSeconds * model.fps));
}

/** Validates a prompt and duration the same way for every engine. */
export function checkMotionRequest(prompt: string, durationSeconds: number): string {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) throw new Error("A prompt is required to generate motion.");
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MOTION_MAX_DURATION_SECONDS) {
    throw new Error(`Duration must be between 0 and ${MOTION_MAX_DURATION_SECONDS} seconds.`);
  }
  return cleanPrompt;
}

/**
 * The runtime's stdout answer, checked against the request: exactly `frameCount` rows of
 * `motionChannelCount` finite numbers. Returns the frames or the named problem.
 */
export function admitRuntimeFrames(raw: unknown, model: MotionModelManifest, frameCount: number): { ok: true; frames: number[][] } | { ok: false; problem: string } {
  const frames = (raw as { frames?: unknown } | null)?.frames;
  if (!Array.isArray(frames)) return { ok: false, problem: "the runtime answer has no frames array" };
  if (frames.length !== frameCount) return { ok: false, problem: `the runtime returned ${frames.length} frames, not ${frameCount}` };
  const channels = motionChannelCount(model);
  for (const [index, row] of frames.entries()) {
    if (!Array.isArray(row) || row.length !== channels) return { ok: false, problem: `frame ${index} does not have ${channels} channels` };
    if (row.some((value) => typeof value !== "number" || !Number.isFinite(value))) return { ok: false, problem: `frame ${index} has a value that is not a finite number` };
  }
  return { ok: true, frames: frames as number[][] };
}

export type MotionModelAdmission =
  | { ok: true; model: MotionModelManifest }
  | { ok: false; problem: string };

/** Admit a user-placed manifest. Every defect is named; nothing is fetched or substituted. */
export function admitMotionModel(raw: unknown): MotionModelAdmission {
  const parsed = motionModelManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, problem: `invalid at ${issue?.path.join(".") || "the top level"}: ${issue?.message ?? "not accepted"}` };
  }
  const model = parsed.data;
  const names = new Set<string>();
  for (const joint of model.joints) {
    if (names.has(joint.name)) return { ok: false, problem: `duplicate joint "${joint.name}"` };
    names.add(joint.name);
  }
  const roots = model.joints.filter((j) => j.parent === null);
  if (roots.length !== 1) return { ok: false, problem: `exactly one root joint is required, found ${roots.length}` };
  for (const joint of model.joints) {
    if (joint.parent !== null && !names.has(joint.parent)) {
      return { ok: false, problem: `joint "${joint.name}" names missing parent "${joint.parent}"` };
    }
  }
  const byName = new Map(model.joints.map((j) => [j.name, j]));
  for (const joint of model.joints) {
    const seen = new Set<string>([joint.name]);
    let cursor = joint;
    while (cursor.parent !== null) {
      if (seen.has(cursor.parent)) return { ok: false, problem: `joint "${joint.name}" is in a parent cycle` };
      seen.add(cursor.parent);
      cursor = byName.get(cursor.parent) as MotionJoint;
    }
  }
  return { ok: true, model };
}

export type MotionGenerationAvailability =
  | { state: "ready"; canGenerate: true; modelName: string; license: string; generatedBy: "fixture" | "runtime" }
  | { state: "missing-model"; canGenerate: false; missingManifest: string; message: string };

/** The surface state. No placed model means no generation is offered — never a fake one. */
export function motionGenerationAvailability(model: MotionModelManifest | null): MotionGenerationAvailability {
  if (!model) {
    return {
      state: "missing-model",
      canGenerate: false,
      missingManifest: MOTION_MODEL_MANIFEST_NAME,
      message: `No text-to-motion model is placed on this Mac. Place a licensed model with its ${MOTION_MODEL_MANIFEST_NAME} manifest to generate motion. Orvlet downloads nothing.`,
    };
  }
  return { state: "ready", canGenerate: true, modelName: model.name, license: model.license, generatedBy: model.format === MOTION_RUNTIME_FORMAT ? "runtime" : "fixture" };
}

export interface GeneratedMotion {
  generatedBy: "fixture" | "runtime";
  modelName: string;
  license: string;
  prompt: string;
  fps: number;
  joints: readonly MotionJoint[];
  /** One row per frame: root Xposition Yposition Zposition, then ZXY rotations per joint in order. */
  frames: readonly (readonly number[])[];
}

function promptSeed(prompt: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < prompt.length; i += 1) {
    hash ^= prompt.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic fixture-engine generation: the prompt seeds per-joint sinusoidal curves. Only an
 * admitted model can be passed in — there is no model-free path.
 */
export function generateMotion(model: MotionModelManifest, prompt: string, durationSeconds: number): GeneratedMotion {
  if (model.format !== MOTION_MODEL_FORMAT) throw new Error("This model runs through its own runtime, not the fixture engine.");
  const cleanPrompt = checkMotionRequest(prompt, durationSeconds);
  const frameCount = motionFrameCount(model, durationSeconds);
  const seed = promptSeed(cleanPrompt);
  const frames: number[][] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const t = frame / model.fps;
    const row: number[] = [0, Math.sin(t * 2 + seed % 7) * 0.5, 0];
    model.joints.forEach((joint, index) => {
      const phase = ((seed >>> (index % 24)) & 0xff) / 255 * Math.PI * 2;
      const amp = joint.amplitudeDeg;
      row.push(
        Math.sin(t * (1 + (index % 3) * 0.5) + phase) * amp,
        Math.sin(t * (0.8 + (index % 2) * 0.4) + phase * 2) * amp * 0.6,
        Math.cos(t * (1.2 + (index % 4) * 0.25) + phase) * amp * 0.8,
      );
    });
    frames.push(row.map((v) => Math.round(v * 1e6) / 1e6));
  }
  return { generatedBy: "fixture", modelName: model.name, license: model.license, prompt: cleanPrompt, fps: model.fps, joints: model.joints, frames };
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);
}

/** Standard BVH: HIERARCHY skeleton plus MOTION frames; duration = frames / fps. */
export function exportBvh(motion: GeneratedMotion): string {
  const children = new Map<string, MotionJoint[]>();
  for (const joint of motion.joints) {
    if (joint.parent === null) continue;
    children.set(joint.parent, [...(children.get(joint.parent) ?? []), joint]);
  }
  const root = motion.joints.find((j) => j.parent === null) as MotionJoint;
  const lines: string[] = ["HIERARCHY"];
  const emit = (joint: MotionJoint, depth: number, isRoot: boolean): void => {
    const pad = "\t".repeat(depth);
    lines.push(`${pad}${isRoot ? "ROOT" : "JOINT"} ${joint.name}`, `${pad}{`);
    lines.push(`${pad}\tOFFSET ${joint.offset.map(fmt).join(" ")}`);
    lines.push(
      isRoot
        ? `${pad}\tCHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation`
        : `${pad}\tCHANNELS 3 Zrotation Xrotation Yrotation`,
    );
    for (const child of children.get(joint.name) ?? []) emit(child, depth + 1, false);
    if ((children.get(joint.name) ?? []).length === 0) {
      lines.push(`${pad}\tEnd Site`, `${pad}\t{`, `${pad}\t\tOFFSET 0 0 0`, `${pad}\t}`);
    }
    lines.push(`${pad}}`);
  };
  emit(root, 0, true);
  lines.push("MOTION", `Frames:\t${motion.frames.length}`, `Frame Time:\t${(1 / motion.fps).toFixed(9)}`);
  for (const frame of motion.frames) lines.push(frame.map(fmt).join(" "));
  return `${lines.join("\n")}\n`;
}

export interface ParsedBvh {
  jointNames: string[];
  frameCount: number;
  frameTime: number;
  durationSeconds: number;
  channelCount: number;
  frames: number[][];
}

/** Read BVH back: skeleton joint names, frame count, duration and channel values. Throws on malformed input. */
export function parseBvh(text: string): ParsedBvh {
  const jointNames: string[] = [];
  let channelCount = 0;
  let frameCount = -1;
  let frameTime = -1;
  const frames: number[][] = [];
  let inMotion = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "MOTION") inMotion = true;
    else if (!inMotion && /^(?:ROOT|JOINT)\s+/u.test(line)) jointNames.push(line.split(/\s+/u)[1] as string);
    else if (!inMotion && line.startsWith("CHANNELS")) channelCount += Number(line.split(/\s+/u)[1]);
    else if (inMotion && line.startsWith("Frames:")) frameCount = Number(line.split(/\s+/u)[1]);
    else if (inMotion && line.startsWith("Frame Time:")) frameTime = Number(line.split(/\s+/u)[2]);
    else if (inMotion && line !== "") frames.push(line.split(/\s+/u).map(Number));
  }
  if (jointNames.length === 0 || frameCount < 0 || !(frameTime > 0)) throw new Error("Not a BVH file with a skeleton and motion section.");
  if (frames.length !== frameCount) throw new Error(`BVH declares ${frameCount} frames but carries ${frames.length}.`);
  for (const frame of frames) {
    if (frame.length !== channelCount || frame.some((v) => !Number.isFinite(v))) {
      throw new Error("A BVH frame does not match the declared channel count.");
    }
  }
  return { jointNames, frameCount, frameTime, durationSeconds: frameCount * frameTime, channelCount, frames };
}
