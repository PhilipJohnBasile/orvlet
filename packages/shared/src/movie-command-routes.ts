// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Command routes (specs/movie-projects.md, "Command routes"): the user-declared route file of video
// tools and the argument list of one request. Pure, so the Local Host (movie projects, media jobs)
// and the CLI (`orvlet video`) read the same file the same way; running a route is the caller's.
import { z } from "zod";

/** The fields of one request a route's arguments can name. */
export interface CommandRouteRequest {
  prompt: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  seed: number;
  /** Absolute paths of image references, in order (the first is a first frame, the second a last frame). */
  referenceImages: string[];
  /** Absolute output path with an `.mp4` extension. */
  outPath: string;
  /** Exact frame count for this clip (a window of a long clip, specs/video-long-windows.md). */
  frames?: number;
  /** Absolute path of the previous window, whose last `conditionFrames` frames condition this clip. */
  conditionVideo?: string;
  conditionFrames?: number;
  /** Pinned stills (row 2640); a route that declares `traits.keyframes` receives one `keyframes` group per entry. */
  keyframes?: Array<{ path: string; frameIndex: number; strength: number; mode: "replace" | "guide" }>;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const RESERVED_COMMAND_ROUTE_IDS = new Set(["procedural-slate", "engine-image-stills"]);

const argSchema = z.union([
  z.string().max(2_000),
  z.object({ when: z.enum(["reference", "second-reference", "condition-video", "keyframes"]), args: z.array(z.string().max(2_000)).min(1).max(10) }).strict(),
]);

export const commandRouteSchema = z
  .object({
    id: z.string().regex(ID_PATTERN),
    label: z.string().min(1).max(120),
    /** `local` runs and stays on this Mac; `external` may contact a service, which the tool decides. */
    kind: z.enum(["local", "external"]),
    executable: z.string().min(1).max(1_000),
    args: z.array(argSchema).max(60).default([]),
    maxClipSeconds: z.number().min(1).max(60),
    timeoutSeconds: z.number().min(10).max(7_200).default(1_800),
    note: z.string().max(500).default(""),
    model: z.string().max(200).optional(),
    traits: z
      .object({
        videoModel: z.boolean().default(false),
        referenceImages: z.boolean().default(false),
        audio: z.boolean().default(false),
        /** The tool takes a previous clip's last frames as conditioning (`condition-video` group). */
        frameConditioning: z.boolean().optional(),
        /** The tool takes several stills pinned to frame indexes (`keyframes` group, repeated per still). */
        keyframes: z.boolean().optional(),
      })
      .default({ videoModel: false, referenceImages: false, audio: false }),
    /**
     * Long clips in overlapping windows (specs/video-long-windows.md): frames per model run and the
     * frame-count rule the model needs (`step * k + 1`). Needs `traits.frameConditioning` and a
     * `{frames}` argument.
     */
    window: z
      .object({
        frames: z.number().int().min(9).max(1_025),
        step: z.number().int().min(1).max(64).default(1),
        maxOverlapFrames: z.number().int().min(1).max(512).default(33),
      })
      .strict()
      .optional(),
    /** Peak memory one clip (or window) of this route needs, as the user measured or declared it. */
    memoryBytes: z.number().int().min(1).max(2 ** 46).optional(),
    /** Fixed, non-secret environment values for the tool. */
    env: z.record(z.string().regex(ENV_NAME), z.string().max(1_000)).default({}),
    /** Names of variables copied from Orvlet's own environment (for example a provider key the user exported). */
    passEnv: z.array(z.string().regex(ENV_NAME)).max(20).default([]),
  })
  .strict();
export type CommandRouteConfig = z.infer<typeof commandRouteSchema>;

export const commandRoutesFileSchema = z
  .object({ schema: z.literal(1), routes: z.array(commandRouteSchema).max(20) })
  .strict()
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const route of file.routes) {
      if (RESERVED_COMMAND_ROUTE_IDS.has(route.id) || seen.has(route.id))
        context.addIssue({ code: "custom", message: `Route id ${route.id} is reserved or repeated.` });
      seen.add(route.id);
      if (!route.executable.startsWith("/"))
        context.addIssue({ code: "custom", message: `Route ${route.id}: the executable must be an absolute path.` });
      if (route.window && !(route.traits.frameConditioning && routeUses(route, "{frames}")))
        context.addIssue({ code: "custom", message: `Route ${route.id}: a window needs traits.frameConditioning and a {frames} argument.` });
      if (bareOptionLikePlaceholder(route))
        context.addIssue({
          code: "custom",
          message: `Route ${route.id}: an argument starting with ${bareOptionLikePlaceholder(route)} could be read as an option when the text starts with "-"; bind it (for example --prompt={prompt}) or put it after a literal "--" argument.`,
        });
    }
  });

function routeUses(route: CommandRouteConfig, placeholder: string): boolean {
  return route.args.some((entry) => (typeof entry === "string" ? [entry] : entry.args).some((item) => item.includes(placeholder)));
}

/**
 * The prompt is free text, so as a whole argument it could begin with "-" and be taken for an option
 * by the tool. Returns the placeholder when an argument starts with it (alone or followed by other text such as {prompt}{seed}) before any literal "--" separator. The
 * other placeholders are numbers or absolute paths and cannot start with "-".
 */
function bareOptionLikePlaceholder(route: CommandRouteConfig): string | null {
  let afterSeparator = false;
  for (const entry of route.args) {
    const items = typeof entry === "string" ? [entry] : entry.args;
    for (const item of items) {
      if (item === "--") afterSeparator = true;
      else if (!afterSeparator && item.trimStart().startsWith("{prompt}")) return "{prompt}";
    }
  }
  return null;
}

/** The argument list for one request: placeholders replaced, reference groups kept only when a reference exists. */
export function buildCommandArgs(config: CommandRouteConfig, request: CommandRouteRequest): string[] {
  const values: Record<string, string> = {
    prompt: request.prompt,
    seed: String(request.seed),
    duration: request.durationSeconds.toFixed(3),
    width: String(request.width),
    height: String(request.height),
    fps: String(request.fps),
    out: request.outPath,
    frames: request.frames === undefined ? "" : String(request.frames),
    condition: request.conditionVideo ?? "",
    condition_frames: request.conditionFrames === undefined ? "" : String(request.conditionFrames),
  };
  const fill = (text: string, reference?: string): string =>
    text.replace(/\{(prompt|seed|duration|width|height|fps|out|reference|frames|condition_frames|condition)\}/g, (_match, name: string) =>
      name === "reference" ? (reference ?? "") : (values[name] ?? ""),
    );
  const args: string[] = [];
  for (const entry of config.args) {
    if (typeof entry === "string") {
      args.push(fill(entry));
      continue;
    }
    if (entry.when === "keyframes") {
      // Items naming {keyframe} (`path:index:strength:mode`) repeat once per pinned still; other items
      // (for example --frames {frames}) are given once, and the group is kept only with keyframes.
      const frames = request.keyframes ?? [];
      if (frames.length > 0)
        for (const item of entry.args) {
          if (!item.includes("{keyframe}")) args.push(fill(item));
          else for (const frame of frames) args.push(item.replace(/\{keyframe\}/g, `${frame.path}:${frame.frameIndex}:${frame.strength}:${frame.mode}`));
        }
      continue;
    }
    if (entry.when === "condition-video") {
      // Kept only for a window that continues an earlier one.
      if (request.conditionVideo) for (const item of entry.args) args.push(fill(item));
      continue;
    }
    // `reference` is the first image (a first frame); `second-reference` the second (a last frame).
    const reference = request.referenceImages[entry.when === "reference" ? 0 : 1];
    if (reference) for (const item of entry.args) args.push(fill(item, reference));
  }
  return args;
}

