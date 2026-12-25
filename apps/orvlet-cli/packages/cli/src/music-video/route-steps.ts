// Route and alignment steps of `orvlet music-video` (specs/music-video-assembly.md "Selected routes",
// "Lyric alignment"): generate a shot still from the selected image route, align untimed lyrics.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BeatOptions } from "./beats.js";
import { type Options, UsageError, integerOption } from "./command-options.js";
import { generateStill } from "./image-route.js";
import { ALIGN_WINDOW_SEC, type LyricAlignmentReport, alignLyricLines, engineWindowAligner, settleTimeline } from "./lyric-align.js";
import type { ParsedLyrics } from "./lyrics.js";
import { QWEN3_ALIGNER_MODEL, checkQwen3AlignerFolder, qwen3WindowAligner } from "./qwen3-aligner.js";
import { VOCAL_STEM_ROUTE, separateVocalStem } from "./vocal-stem.js";
import { type ProjectShot, type ShotVisual, relativeToProject, resolveProjectPath, sha256File } from "./project.js";
import { type RequestBudget, type Route, RouteError, resolveRoute } from "./routes.js";

export function beatOptions(options: Options): BeatOptions {
  const tempo = options.single.get("--tempo");
  const first = options.single.get("--first-beat");
  if (first !== undefined && tempo === undefined) throw new UsageError("--first-beat needs --tempo BPM.");
  const tempoBpm = tempo === undefined ? undefined : Number(tempo);
  if (tempoBpm !== undefined && !(tempoBpm >= 40 && tempoBpm <= 240)) throw new UsageError("--tempo must be between 40 and 240 BPM.");
  const firstBeatSec = first === undefined ? undefined : Number(first);
  if (firstBeatSec !== undefined && !(firstBeatSec >= 0)) throw new UsageError("--first-beat must be a time in seconds, 0 or more.");
  return { ...(tempoBpm === undefined ? {} : { tempoBpm }), ...(firstBeatSec === undefined ? {} : { firstBeatSec }) };
}

export function imageRoute(options: Options): Route {
  const endpoint = options.single.get("--image-endpoint");
  if (endpoint === undefined) throw new UsageError("Generating visuals needs --image-endpoint URL: the image route is always chosen explicitly.");
  const maxRequests = integerOption(options, "--max-requests", 1);
  try {
    return resolveRoute({
      endpoint,
      label: "image",
      env: process.env,
      ...(options.single.get("--image-token-env") === undefined ? {} : { tokenEnv: options.single.get("--image-token-env") as string }),
      ...(options.single.get("--external-consent-by") === undefined ? {} : { consentBy: options.single.get("--external-consent-by") as string }),
      ...(maxRequests === undefined ? {} : { maxRequests }),
    });
  } catch (error) {
    if (error instanceof RouteError) throw new UsageError(error.message);
    throw error;
  }
}

/** One still for a shot from the selected image route; the PNG is stored beside the project. */
export async function generateShotVisual(input: {
  options: Options;
  route: Route;
  budget: RequestBudget;
  projectFile: string;
  shot: ProjectShot;
  revision: number;
  prompt: string;
  seed: number;
  written: string[];
}): Promise<ShotVisual> {
  const { options, route, shot } = input;
  const size = options.single.get("--image-size") ?? "512x512";
  const steps = integerOption(options, "--image-steps", 1);
  const model = options.single.get("--image-model");
  let reference: { png: Uint8Array; strength: number } | undefined;
  if (options.flags.has("--condition-on-reference")) {
    if (route.kind !== "local") throw new UsageError("A reference image never leaves this Mac: --condition-on-reference needs a local image route.");
    if (shot.reference === undefined) {
      throw new UsageError(`Shot ${shot.id} has no consented reference image to condition on.`);
    }
    if (shot.reference.consent.granted !== true) throw new UsageError(`The reference of ${shot.id} has no granted consent.`);
    const referencePath = resolveProjectPath(input.projectFile, shot.reference.path);
    if ((await sha256File(referencePath)) !== shot.reference.sha256) throw new Error(`The reference image of ${shot.id} changed since consent was recorded.`);
    const strength = Number(options.single.get("--reference-strength") ?? "0.7");
    if (!(strength > 0 && strength <= 1)) throw new UsageError("--reference-strength must be above 0 and at most 1.");
    reference = { png: await readFile(referencePath), strength };
  }
  input.budget.take();
  const still = await generateStill(route, {
    prompt: input.prompt,
    size,
    seed: input.seed,
    ...(model === undefined ? {} : { model }),
    ...(steps === undefined ? {} : { steps }),
    ...(reference === undefined ? {} : { reference }),
  });
  const directory = `${projectStem(input.projectFile)}.visuals`;
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${shot.id}-r${input.revision}-seed${still.seed}.png`);
  await writeFile(file, still.png);
  input.written.push(file);
  return {
    kind: "image",
    path: relativeToProject(input.projectFile, file),
    sha256: await sha256File(file),
    generated: {
      route: route.kind,
      host: route.host,
      model: still.model,
      seed: still.seed,
      ...(steps === undefined ? {} : { steps }),
      size: still.size,
      promptSha256: still.promptSha256,
      createdAt: new Date().toISOString(),
      conditionedOnReference: reference !== undefined,
      ...(route.consent === undefined ? {} : { consent: { by: route.consent.by, uploadScope: "prompt" as const, maxRequests: route.consent.maxRequests } }),
    },
  };
}

function projectStem(file: string): string {
  return file.replace(/\.mvproj\.json$|\.json$/u, "");
}

export async function alignUntimedLyrics(options: Options, audioFile: string, durationSec: number, lyrics: ParsedLyrics, projectFile?: string) {
  if (lyrics.timing !== "estimated") {
    throw new UsageError(lyrics.timing === "none" ? "--align-lyrics needs --lyrics FILE." : "These lyrics already carry timing; --align-lyrics is for untimed lyrics.");
  }
  const endpoint = options.single.get("--align-endpoint");
  const qwen3 = options.single.get("--align-qwen3");
  const python = options.single.get("--align-python") ?? process.env.ORVLET_AUDIO_PYTHON;
  let model: string;
  let route: Route | undefined;
  if (qwen3 !== undefined) {
    // Local Qwen3-ForcedAligner-0.6B through mlx-audio (row 2529): no endpoint, nothing leaves this Mac.
    if (endpoint !== undefined || options.single.has("--align-model")) throw new UsageError("--align-qwen3 replaces --align-endpoint and --align-model; give one or the other.");
    if (!qwen3.startsWith("/")) throw new UsageError("--align-qwen3 must be an absolute folder path.");
    if (python === undefined || python === "") throw new UsageError("--align-qwen3 needs --align-python EXE (or ORVLET_AUDIO_PYTHON): a local Python with mlx-audio.");
    try {
      await checkQwen3AlignerFolder(qwen3);
    } catch (error) {
      if (error instanceof RouteError) throw new UsageError(error.message);
      throw error;
    }
    model = `${QWEN3_ALIGNER_MODEL} (${qwen3})`;
  } else {
    const whisper = options.single.get("--align-model");
    if (endpoint === undefined || whisper === undefined) {
      throw new UsageError("--align-lyrics needs --align-qwen3 FOLDER, or --align-endpoint URL and --align-model FOLDER (an absolute Whisper checkpoint folder known to the engine).");
    }
    if (!whisper.startsWith("/")) throw new UsageError("--align-model must be an absolute folder path.");
    model = whisper;
    try {
      route = resolveRoute({
        endpoint,
        label: "alignment",
        env: process.env,
        ...(options.single.get("--align-token-env") === undefined ? {} : { tokenEnv: options.single.get("--align-token-env") as string }),
      });
    } catch (error) {
      if (error instanceof RouteError) throw new UsageError(error.message);
      throw error;
    }
    if (route.kind !== "local") throw new UsageError("Lyric alignment sends the track's audio to the route, so it runs only on a local route (a loopback endpoint).");
  }
  // Optional vocal stem (specs/music-video-assembly.md "Vocal stem"): windows are cut from the
  // separated vocal estimate instead of the full mix; the source audio is unchanged.
  const vocalsModelDir = options.single.get("--align-vocals-model-dir");
  let alignSource = audioFile;
  let vocalStem: LyricAlignmentReport["vocalStem"];
  if (vocalsModelDir !== undefined) {
    if (!vocalsModelDir.startsWith("/")) throw new UsageError("--align-vocals-model-dir must be an absolute folder path.");
    if (python === undefined || python === "") throw new UsageError("--align-vocals-model-dir needs --align-python EXE (or ORVLET_AUDIO_PYTHON): a local Python with mlx-audio.");
    if (projectFile === undefined) throw new UsageError("A vocal stem is written next to the project: use plan --out PROJECT.");
    const stemFile = `${projectStem(projectFile)}.vocals.wav`;
    const record = await separateVocalStem({ audioFile, outFile: stemFile, python, modelDir: vocalsModelDir });
    alignSource = stemFile;
    vocalStem = {
      route: VOCAL_STEM_ROUTE,
      model: record.model,
      weightsSha256: record.weightsSha256,
      helperSha256: record.helperSha256,
      path: relativeToProject(projectFile, stemFile),
      sha256: record.sha256,
      chunks: record.chunks,
      seconds: record.seconds,
      limits: record.limits,
    };
  } else if (options.single.has("--align-python") && qwen3 === undefined) {
    throw new UsageError("--align-python is only used with --align-vocals-model-dir or --align-qwen3.");
  }
  const align =
    route === undefined
      ? qwen3WindowAligner({ python: python as string, modelDir: qwen3 as string, audioFile: alignSource })
      : engineWindowAligner({ route, audioFile: alignSource, modelPath: model });
  const outcome = await alignLyricLines({ lines: lyrics.lines, durationSec, align });
  if (outcome.aligned.size * 2 < lyrics.lines.length) {
    throw new Error(
      `Only ${outcome.aligned.size} of ${lyrics.lines.length} lyric lines were heard in the audio, so they were not aligned and nothing was written. Re-run without --align-lyrics to keep estimated timing.${
        outcome.routeRefusals.length === 0 ? "" : ` The alignment route answered: ${outcome.routeRefusals.join(" | ")}`
      }`,
    );
  }
  const settled = settleTimeline(outcome.lines, outcome.aligned, durationSec);
  const unaligned = lyrics.lines.filter((line) => !outcome.aligned.has(line.id)).map((line) => line.id);
  const report: LyricAlignmentReport = {
    route: "local",
    model,
    windowSec: ALIGN_WINDOW_SEC,
    windows: outcome.windows,
    linesAligned: outcome.aligned.size,
    linesTotal: lyrics.lines.length,
    wordsMatched: outcome.wordsMatched,
    wordsTotal: outcome.wordsTotal,
    unalignedLineIds: unaligned,
    ...(vocalStem === undefined ? {} : { vocalStem }),
  };
  const warnings = [
    `Lyric timing comes from forced alignment (${outcome.aligned.size} of ${lyrics.lines.length} lines heard${vocalStem === undefined ? "" : " in the separated vocal stem"}); alignment can be off on sung or noisy vocals.`,
    ...(unaligned.length > 0 ? [`Lines ${unaligned.join(", ")} were not heard in the audio and keep estimated timing.`] : []),
  ];
  const aligned: ParsedLyrics = { timing: "aligned", lines: settled, warnings };
  return { aligned, report };
}
