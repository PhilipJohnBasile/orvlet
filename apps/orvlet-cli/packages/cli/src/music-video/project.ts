// Project file for `orvlet music-video` (specs/music-video-assembly.md "Project file").
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const consent = z.object({
  granted: z.literal(true),
  subject: z.string().min(1).max(120),
  grantedBy: z.string().min(1).max(120),
  recordedAt: z.string().min(1),
});
const generated = z.object({
  route: z.enum(["local", "external"]),
  host: z.string().min(1),
  model: z.string().min(1),
  seed: z.number().int().min(0),
  steps: z.number().int().positive().optional(),
  size: z.string(),
  promptSha256: sha,
  createdAt: z.string(),
  conditionedOnReference: z.boolean(),
  consent: z.object({ by: z.string().min(1), uploadScope: z.literal("prompt"), maxRequests: z.number().int().positive() }).optional(),
});
const visual = z.object({
  kind: z.enum(["image", "clip", "placeholder"]),
  path: z.string().min(1).optional(),
  sha256: sha.optional(),
  generated: generated.optional(),
});
const reference = z.object({
  path: z.string().min(1),
  sha256: sha,
  consent,
  use: z.literal("local-only"),
});
const historyEntry = z.object({
  revision: z.number().int().min(1),
  at: z.string(),
  reason: z.string().max(300),
  visual,
  prompt: z.string().max(2000),
});
const shot = z.object({
  id: z.string().regex(/^s\d{2,3}$/),
  startSec: z.number().min(0),
  endSec: z.number().positive(),
  boundary: z.enum(["start", "lyric", "beat", "time"]),
  alignment: z.enum(["beat", "lyric", "unaligned"]),
  lyricLineIds: z.array(z.string()),
  prompt: z.string().max(2000),
  visual,
  reference: reference.optional(),
  revision: z.number().int().min(1),
  history: z.array(historyEntry),
});

export const musicVideoProjectSchema = z.object({
  version: z.literal(1),
  name: z.string().min(1).max(120),
  createdAt: z.string(),
  audio: z.object({
    path: z.string().min(1),
    sha256: sha,
    durationSec: z.number().positive(),
    sampleRate: z.number().int().positive(),
    channels: z.number().int().positive(),
    source: z.literal("provided"),
  }),
  analysis: z.object({
    method: z.string(),
    tempoSource: z.enum(["detected", "user"]).optional(),
    tempoBpm: z.number().min(0),
    beats: z.array(z.number().min(0)),
    onsets: z.array(z.number().min(0)),
    confidence: z.number().min(0).max(1),
    tempoStability: z.number().min(0).max(1),
    reliable: z.boolean(),
    warnings: z.array(z.string()),
  }),
  lyrics: z.object({
    timing: z.enum(["timed", "aligned", "estimated", "none"]),
    alignment: z
      .object({
        route: z.enum(["local", "external"]),
        model: z.string(),
        windowSec: z.number().positive(),
        windows: z.number().int().min(0),
        linesAligned: z.number().int().min(0),
        linesTotal: z.number().int().min(0),
        wordsMatched: z.number().int().min(0),
        wordsTotal: z.number().int().min(0),
        unalignedLineIds: z.array(z.string()),
        /** The vocal estimate the windows were cut from (specs/music-video-assembly.md "Vocal stem"). */
        vocalStem: z
          .object({
            route: z.literal("mlx-mel-roformer"),
            model: z.string(),
            weightsSha256: z.string(),
            helperSha256: sha,
            path: z.string(),
            sha256: sha,
            chunks: z.number().int().min(0),
            seconds: z.number().min(0),
            limits: z.string(),
          })
          .optional(),
      })
      .optional(),
    lines: z.array(z.object({ id: z.string(), text: z.string(), startSec: z.number(), endSec: z.number() })),
  }),
  shots: z.array(shot).min(1),
  export: z
    .object({
      path: z.string(),
      audioDecodedSha256: sha,
      audioCompare: z.enum(["decoded-samples", "compressed-packets"]).optional(),
      width: z.number().int(),
      height: z.number().int(),
      fps: z.number(),
      renderedAt: z.string(),
      stale: z.boolean().optional(),
    })
    .optional(),
  lipSync: z.literal("unsupported"),
  audioConditioning: z.literal("none"),
});

export type MusicVideoProject = z.infer<typeof musicVideoProjectSchema>;
export type ProjectShot = z.infer<typeof shot>;
export type ShotVisual = z.infer<typeof visual>;

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export function resolveProjectPath(projectFile: string, relativePath: string): string {
  return isAbsolute(relativePath) ? relativePath : resolve(dirname(projectFile), relativePath);
}

export function relativeToProject(projectFile: string, absolutePath: string): string {
  return relative(dirname(resolve(projectFile)), resolve(absolutePath));
}

export async function loadProject(projectFile: string): Promise<MusicVideoProject> {
  const raw: unknown = JSON.parse(await readFile(projectFile, "utf8"));
  if (typeof raw === "object" && raw !== null && "version" in raw && typeof raw.version === "number" && raw.version > 1) {
    throw new Error(`Project version ${raw.version} is newer than this CLI understands (1); it was not changed.`);
  }
  const parsed = musicVideoProjectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid project file: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  validateShots(parsed.data);
  return parsed.data;
}

export function validateShots(project: MusicVideoProject): void {
  let cursor = 0;
  for (const s of project.shots) {
    if (Math.abs(s.startSec - cursor) > 0.0005) throw new Error(`Shots are not contiguous at ${s.id}.`);
    if (s.endSec <= s.startSec) throw new Error(`Shot ${s.id} has no duration.`);
    cursor = s.endSec;
  }
  if (Math.abs(cursor - project.audio.durationSec) > 0.01) throw new Error("Shots do not cover the audio duration.");
}

export async function saveProject(projectFile: string, project: MusicVideoProject): Promise<void> {
  validateShots(project);
  const temporary = join(dirname(resolve(projectFile)), `.${Date.now()}.${process.pid}.mvproj.tmp`);
  await writeFile(temporary, `${JSON.stringify(project, null, 2)}\n`, "utf8");
  await rename(temporary, projectFile);
}
