// `orvlet music-video` (specs/music-video-assembly.md): beat/lyric-aligned music-video projects that
// are editable, exportable and reopenable. Exit codes: 0 success, 1 failed operation or failed
// verification, 2 usage error or refused request.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { analyzeBeats, type BeatAnalysis, type BeatOptions } from "./beats.js";
import { MissingToolError, probe, runTool } from "./ffmpeg.js";
import { inspectProject } from "./inspect.js";
import { type ParsedLyrics, parseLyrics } from "./lyrics.js";
import { planShots } from "./plan.js";
import {
  type MusicVideoProject,
  type ProjectShot,
  type ShotVisual,
  loadProject,
  relativeToProject,
  saveProject,
  sha256File,
} from "./project.js";
import { renderProject } from "./render.js";
import { promptForShot } from "./image-route.js";
import { UsageError, type Options, integerOption, numberOption, pairs, parseOptions, required } from "./command-options.js";
import { alignUntimedLyrics, beatOptions, generateShotVisual, imageRoute } from "./route-steps.js";
import type { LyricAlignmentReport } from "./lyric-align.js";
import { RequestBudget } from "./routes.js";
import { unlink } from "node:fs/promises";
import { type DecodedAudio, decodeWav, isWav } from "./wav.js";

export const MUSIC_VIDEO_USAGE = `Usage: orvlet music-video <analyze|plan|render|inspect|regenerate|reference> [options]

Beat- and lyric-aligned music-video projects (specs/music-video-assembly.md). Everything stays on this Mac.
Cutting visuals to a soundtrack is arrangement only: lip synchronization and audio-conditioned
generation are unsupported and refused.

  analyze <audio> [--lyrics FILE] [--tempo BPM [--first-beat S]] [--out FILE] [--json]
  plan <audio> --out PROJECT [--lyrics FILE] [--tempo BPM [--first-beat S]] [--shot-beats N] [--min-shot S] [--max-shot S]
       [--visual SHOT=FILE]... [--prompt SHOT=TEXT]...
       [--reference SHOT=FILE --consent-subject NAME --consent-by NAME]
       [--align-lyrics (--align-qwen3 FOLDER | --align-endpoint URL --align-model FOLDER [--align-token-env VAR])
        [--align-vocals-model-dir FOLDER] [--align-python EXE]]
       [--generate-visuals --image-endpoint URL [--image-token-env VAR] [--image-model ID] [--image-size WxH]
        [--image-steps N] [--image-seed N] [--style TEXT] [--condition-on-reference] [--reference-strength X]
        [--external-consent-by NAME --max-requests N]] [--json]
  render <project> --out VIDEO(.mkv|.mov|.mp4) [--size WxH] [--json]
  inspect <project> [--video FILE] [--json]
  regenerate <project> --shot ID (--visual FILE | --prompt TEXT | --generate --image-endpoint URL ...) [--reason TEXT] [--json]
  reference <project> --shot ID --file IMAGE --consent-subject NAME --consent-by NAME [--json]`;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const CLIP_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm", ".m4v"]);

async function visualFor(projectFile: string, file: string): Promise<ShotVisual> {
  const extension = extname(file).toLowerCase();
  const kind = IMAGE_EXTENSIONS.has(extension) ? "image" : CLIP_EXTENSIONS.has(extension) ? "clip" : undefined;
  if (kind === undefined) throw new UsageError(`Unsupported visual file type "${extension}" (use an image or a video clip).`);
  return { kind, path: relativeToProject(projectFile, file), sha256: await sha256File(resolve(file)) };
}

async function consentFor(options: Options, file: string, projectFile: string): Promise<NonNullable<ProjectShot["reference"]>> {
  const subject = options.single.get("--consent-subject")?.trim();
  const grantedBy = options.single.get("--consent-by")?.trim();
  if (subject === undefined || grantedBy === undefined || subject === "" || grantedBy === "") {
    throw new UsageError("A reference image needs --consent-subject and --consent-by: references without a consent record are refused.");
  }
  return {
    path: relativeToProject(projectFile, file),
    sha256: await sha256File(resolve(file)),
    consent: { granted: true, subject, grantedBy, recordedAt: new Date().toISOString() },
    use: "local-only",
  };
}

async function loadAudio(file: string): Promise<{ audio: DecodedAudio; sampleRate: number; channels: number }> {
  const bytes = await readFile(file);
  if (isWav(bytes)) {
    const audio = decodeWav(bytes);
    return { audio, sampleRate: audio.sampleRate, channels: audio.channels };
  }
  const info = await probe(file);
  const work = await mkdtemp(join(tmpdir(), "orvlet-mv-audio-"));
  try {
    const wav = join(work, "decoded.wav");
    await runTool("ffmpeg", ["-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "22050", "-c:a", "pcm_s16le", wav]);
    const audio = decodeWav(await readFile(wav));
    return { audio, sampleRate: info.sampleRate ?? audio.sampleRate, channels: info.channels ?? 1 };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function analyzeAudio(file: string, lyricsFile: string | undefined, beats: BeatOptions = {}) {
  const loaded = await loadAudio(file);
  const analysis: BeatAnalysis = analyzeBeats(loaded.audio.mono, loaded.audio.sampleRate, beats);
  const lyrics: ParsedLyrics =
    lyricsFile === undefined ? { timing: "none", lines: [], warnings: [] } : parseLyrics(await readFile(lyricsFile, "utf8"), loaded.audio.durationSec);
  return { ...loaded, analysis, lyrics };
}

function emit(ctx: RunContext, json: boolean, value: unknown, text: string): void {
  ctx.stdout.write(json ? `${JSON.stringify(value)}\n` : `${text}\n`);
}

function summarizeAnalysis(analysis: BeatAnalysis, lyrics: ParsedLyrics, durationSec: number): string {
  const lines = [
    `Duration ${durationSec.toFixed(2)} s, tempo ${analysis.tempoBpm} BPM, ${analysis.beats.length} beats, ${analysis.onsets.length} onsets.`,
    `Beat confidence ${analysis.confidence} (${analysis.reliable ? "reliable" : "UNRELIABLE"}), stability ${analysis.tempoStability}.`,
    `Lyrics: ${lyrics.timing}, ${lyrics.lines.length} lines.`,
  ];
  for (const warning of [...analysis.warnings, ...lyrics.warnings]) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}

async function runAnalyze(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("analyze needs an audio file.");
  const result = await analyzeAudio(resolve(file), options.single.get("--lyrics"), beatOptions(options));
  const report = {
    audio: { path: file, durationSec: result.audio.durationSec, sampleRate: result.sampleRate, channels: result.channels },
    analysis: result.analysis,
    lyrics: { timing: result.lyrics.timing, lines: result.lyrics.lines, warnings: result.lyrics.warnings },
  };
  const out = options.single.get("--out");
  if (out !== undefined) await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
  emit(ctx, options.flags.has("--json"), report, summarizeAnalysis(result.analysis, result.lyrics, result.audio.durationSec));
  return 0;
}

async function runPlan(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("plan needs an audio file.");
  const projectFile = resolve(required(options, "--out"));
  const audioFile = resolve(file);
  const visuals = pairs(options.repeated.get("--visual"), "--visual");
  const prompts = pairs(options.repeated.get("--prompt"), "--prompt");
  const references = pairs(options.repeated.get("--reference"), "--reference");
  const analyzed = await analyzeAudio(audioFile, options.single.get("--lyrics"), beatOptions(options));
  let alignmentReport: LyricAlignmentReport | undefined;
  let lyricsOut: ParsedLyrics = analyzed.lyrics;
  if (options.flags.has("--align-lyrics")) {
    const outcome = await alignUntimedLyrics(options, audioFile, analyzed.audio.durationSec, analyzed.lyrics, projectFile);
    lyricsOut = outcome.aligned;
    alignmentReport = outcome.report;
  }
  const result = { ...analyzed, lyrics: lyricsOut };
  const shotBeats = numberOption(options, "--shot-beats");
  const minShotSec = numberOption(options, "--min-shot");
  const maxShotSec = numberOption(options, "--max-shot");
  let planned;
  try {
    planned = planShots({
      durationSec: result.audio.durationSec,
      beats: result.analysis.beats,
      tempoBpm: result.analysis.tempoBpm,
      reliable: result.analysis.reliable,
      lyrics: result.lyrics,
      ...(shotBeats === undefined ? {} : { shotBeats }),
      ...(minShotSec === undefined ? {} : { minShotSec }),
      ...(maxShotSec === undefined ? {} : { maxShotSec }),
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const ids = new Set(planned.map((s) => s.id));
  for (const id of [...visuals.keys(), ...prompts.keys(), ...references.keys()]) {
    if (!ids.has(id)) throw new UsageError(`Unknown shot "${id}" (planned shots: ${[...ids].join(", ")}).`);
  }
  const shots: ProjectShot[] = [];
  for (const shot of planned) {
    const visualFile = visuals.get(shot.id);
    const referenceFile = references.get(shot.id);
    shots.push({
      ...shot,
      lyricLineIds: [...shot.lyricLineIds],
      prompt: prompts.get(shot.id) ?? "",
      visual: visualFile === undefined ? { kind: "placeholder" } : await visualFor(projectFile, resolve(visualFile)),
      ...(referenceFile === undefined ? {} : { reference: await consentFor(options, resolve(referenceFile), projectFile) }),
      revision: 1,
      history: [],
    });
  }
  const generatedFiles: string[] = [];
  if (options.flags.has("--generate-visuals")) {
    const route = imageRoute(options);
    const budget = new RequestBudget(route);
    const baseSeed = integerOption(options, "--image-seed", 0) ?? 1000;
    const style = options.single.get("--style") ?? "";
    try {
      for (const [index, shot] of shots.entries()) {
        if (shot.visual.kind !== "placeholder") continue; // a supplied visual is never overwritten
        const prompt = promptForShot({
          prompt: shot.prompt,
          style,
          lyricTexts: result.lyrics.lines.filter((l) => shot.lyricLineIds.includes(l.id)).map((l) => l.text),
        });
        if (prompt.trim() === "") {
          throw new UsageError(`Shot ${shot.id} has nothing to draw from: give --prompt ${shot.id}=TEXT, --style TEXT or lyrics for --generate-visuals.`);
        }
        const visual = await generateShotVisual({ options, route, budget, projectFile, shot, revision: 1, prompt, seed: baseSeed + index, written: generatedFiles });
        shots[index] = { ...shot, prompt, visual };
      }
    } catch (error) {
      for (const file of generatedFiles) await unlink(file).catch(() => undefined);
      throw error;
    }
  }
  const project: MusicVideoProject = {
    version: 1,
    name: options.single.get("--name") ?? basename(projectFile).replace(/\.mvproj\.json$|\.json$/u, ""),
    createdAt: new Date().toISOString(),
    audio: {
      path: relativeToProject(projectFile, audioFile),
      sha256: await sha256File(audioFile),
      durationSec: Number(result.audio.durationSec.toFixed(3)),
      sampleRate: result.sampleRate,
      channels: result.channels,
      source: "provided",
    },
    analysis: { ...result.analysis, beats: [...result.analysis.beats], onsets: [...result.analysis.onsets], warnings: [...result.analysis.warnings, ...result.lyrics.warnings] },
    lyrics: {
      timing: result.lyrics.timing,
      lines: result.lyrics.lines.map((l) => ({ ...l })),
      ...(alignmentReport === undefined ? {} : { alignment: alignmentReport }),
    },
    shots,
    lipSync: "unsupported",
    audioConditioning: "none",
  };
  await saveProject(projectFile, project);
  const summary = [
    summarizeAnalysis(result.analysis, result.lyrics, result.audio.durationSec),
    `Planned ${shots.length} shots:`,
    ...shots.map((s) => `  ${s.id} ${s.startSec.toFixed(2)}-${s.endSec.toFixed(2)} s boundary=${s.boundary} alignment=${s.alignment} visual=${s.visual.kind}`),
    `Project written to ${projectFile}`,
  ].join("\n");
  emit(ctx, options.flags.has("--json"), { project: projectFile, shots: shots.length, analysis: project.analysis, lyricsTiming: project.lyrics.timing, plan: shots.map((s) => ({ id: s.id, startSec: s.startSec, endSec: s.endSec, boundary: s.boundary, alignment: s.alignment, visual: s.visual.kind })) }, summary);
  return 0;
}

async function runRender(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("render needs a project file.");
  const projectFile = resolve(file);
  const output = resolve(required(options, "--out"));
  const size = /^(\d{3,4})x(\d{3,4})$/u.exec(options.single.get("--size") ?? "640x360");
  if (size === null) throw new UsageError("--size must look like 640x360.");
  const width = Number(size[1]);
  const height = Number(size[2]);
  if (width % 2 !== 0 || height % 2 !== 0) throw new UsageError("--size dimensions must be even.");
  const project = await loadProject(projectFile);
  const audioPath = resolve(projectFile, "..", project.audio.path);
  if ((await sha256File(audioPath)) !== project.audio.sha256) {
    throw new Error("The source audio changed since the project was planned; re-plan before rendering.");
  }
  const result = await renderProject({ projectFile, project, output, width, height });
  if (!result.audioUnchanged) {
    throw new Error("The exported audio is not identical to the source audio; the export was not recorded.");
  }
  const updated: MusicVideoProject = {
    ...project,
    export: {
      path: relativeToProject(projectFile, output),
      audioDecodedSha256: result.exportAudioSha256,
      audioCompare: result.audioCompare,
      width,
      height,
      fps: result.fps,
      renderedAt: new Date().toISOString(),
    },
  };
  await saveProject(projectFile, updated);
  emit(ctx, options.flags.has("--json"), result, `Rendered ${output}: ${result.frames} frames at ${result.fps} fps, ${result.segments} segments, ${result.beatFlashes} beat flashes. Audio stream copied and verified unchanged (${result.exportAudioSha256.slice(0, 12)}).`);
  return 0;
}

async function runInspect(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("inspect needs a project file.");
  const projectFile = resolve(file);
  const project = await loadProject(projectFile);
  const video = options.single.get("--video");
  const report = await inspectProject(projectFile, project, video === undefined ? undefined : resolve(video));
  const lines = [`${project.name}: ${report.shots} shots, ${project.analysis.beats.length} beats, lyrics ${project.lyrics.timing}.`];
  for (const check of report.files) lines.push(`  ${check.role}: ${check.status} (${check.path})`);
  if (report.video !== undefined) {
    const v = report.video;
    lines.push(
      `Video ${v.frames}/${v.expectedFrames} frames, audio ${v.audioUnchanged ? "identical to source" : "DIFFERENT from source"}.`,
      `  beat flashes ${v.beatFlashes.matched}/${v.beatFlashes.expected} within ${v.toleranceFrames} frame (max offset ${v.beatFlashes.maxOffsetFrames}), unexpected ${v.beatFlashes.unexpectedObserved.length}`,
      `  lyric markers ${v.lyricMarkers.matched}/${v.lyricMarkers.expected} (max offset ${v.lyricMarkers.maxOffsetFrames}), unexpected ${v.lyricMarkers.unexpectedObserved.length}`,
      `  cuts ${v.cuts.matched}/${v.cuts.expected} observed, ${v.cuts.unobservable.length} not visible in the footage, unexpected ${v.cuts.unexpectedObserved.length}`,
    );
  }
  for (const warning of report.warnings) lines.push(`Warning: ${warning}`);
  lines.push(report.ok ? "Inspection passed." : "Inspection FAILED.");
  emit(ctx, options.flags.has("--json"), report, lines.join("\n"));
  return report.ok ? 0 : 1;
}

async function runRegenerate(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("regenerate needs a project file.");
  const projectFile = resolve(file);
  const shotId = required(options, "--shot");
  const visualFile = options.repeated.get("--visual")?.at(-1);
  const prompt = options.repeated.get("--prompt")?.at(-1);
  const generate = options.flags.has("--generate");
  if (visualFile === undefined && prompt === undefined && !generate) throw new UsageError("regenerate needs --visual FILE, --prompt TEXT and/or --generate with an image route.");
  if (generate && visualFile !== undefined) throw new UsageError("--generate and --visual are alternatives: a shot gets one new visual.");
  const project = await loadProject(projectFile);
  const index = project.shots.findIndex((s) => s.id === shotId);
  if (index < 0) throw new UsageError(`Unknown shot "${shotId}".`);
  const before = structuredClone(project);
  const target = project.shots[index] as ProjectShot;
  const at = new Date().toISOString();
  const history = [...target.history, { revision: target.revision, at, reason: options.single.get("--reason") ?? "", visual: target.visual, prompt: target.prompt }];
  let newPrompt = prompt ?? target.prompt;
  let newVisual: ShotVisual = target.visual;
  const written: string[] = [];
  if (generate) {
    const route = imageRoute(options);
    if (newPrompt.trim() === "") {
      newPrompt = promptForShot({
        prompt: "",
        style: options.single.get("--style") ?? "",
        lyricTexts: project.lyrics.lines.filter((l) => target.lyricLineIds.includes(l.id)).map((l) => l.text),
      });
    }
    if (newPrompt.trim() === "") {
      throw new UsageError(`Shot ${target.id} has nothing to draw from: give --prompt TEXT, --style TEXT or lyrics for --generate.`);
    }
    const seed = integerOption(options, "--image-seed", 0) ?? (target.visual.generated === undefined ? 1 : target.visual.generated.seed + 1);
    try {
      newVisual = await generateShotVisual({ options, route, budget: new RequestBudget(route), projectFile, shot: target, revision: target.revision + 1, prompt: newPrompt, seed, written });
    } catch (error) {
      for (const file of written) await unlink(file).catch(() => undefined);
      throw error;
    }
  } else if (visualFile !== undefined) {
    newVisual = await visualFor(projectFile, resolve(visualFile));
  }
  const changed: ProjectShot = {
    ...target,
    prompt: newPrompt,
    visual: newVisual,
    revision: target.revision + 1,
    history,
  };
  const shots = project.shots.map((s, i) => (i === index ? changed : s));
  const updated: MusicVideoProject = {
    ...project,
    shots,
    ...(project.export === undefined ? {} : { export: { ...project.export, stale: true } }),
  };
  const untouched =
    JSON.stringify(before.audio) === JSON.stringify(updated.audio) &&
    JSON.stringify(before.analysis) === JSON.stringify(updated.analysis) &&
    before.shots.every((s, i) => i === index || JSON.stringify(s) === JSON.stringify(updated.shots[i])) &&
    before.shots.every((s, i) => s.startSec === updated.shots[i]?.startSec && s.endSec === updated.shots[i]?.endSec);
  if (!untouched) throw new Error("Internal check failed: regeneration would change more than one shot.");
  await saveProject(projectFile, updated);
  emit(
    ctx,
    options.flags.has("--json"),
    { shot: shotId, revision: changed.revision, history: changed.history.length, otherShotsUnchanged: true, audioUnchanged: true, exportStale: updated.export !== undefined },
    `Shot ${shotId} is now revision ${changed.revision}; other shots, cut times and the source audio are unchanged.${updated.export === undefined ? "" : " The earlier export is marked stale; render again."}`,
  );
  return 0;
}

async function runReference(ctx: RunContext, options: Options): Promise<number> {
  const file = options.positional[0];
  if (file === undefined) throw new UsageError("reference needs a project file.");
  const projectFile = resolve(file);
  const shotId = required(options, "--shot");
  const referenceFile = resolve(required(options, "--file"));
  const project = await loadProject(projectFile);
  if (!project.shots.some((s) => s.id === shotId)) throw new UsageError(`Unknown shot "${shotId}".`);
  const reference = await consentFor(options, referenceFile, projectFile);
  const updated: MusicVideoProject = {
    ...project,
    shots: project.shots.map((s) => (s.id === shotId ? { ...s, reference } : s)),
    ...(project.export === undefined ? {} : { export: { ...project.export, stale: true } }),
  };
  await saveProject(projectFile, updated);
  emit(ctx, options.flags.has("--json"), { shot: shotId, reference }, `Reference attached to ${shotId} with consent from ${reference.consent.grantedBy} for ${reference.consent.subject}; it stays local.`);
  return 0;
}

export async function runMusicVideoCommand(ctx: RunContext, argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    ctx.stdout.write(`${MUSIC_VIDEO_USAGE}\n`);
    return 0;
  }
  try {
    const options = parseOptions(rest);
    switch (subcommand) {
      case "analyze": return await runAnalyze(ctx, options);
      case "plan": return await runPlan(ctx, options);
      case "render": return await runRender(ctx, options);
      case "inspect": return await runInspect(ctx, options);
      case "regenerate": return await runRegenerate(ctx, options);
      case "reference": return await runReference(ctx, options);
      default: throw new UsageError(`Unknown music-video subcommand: ${subcommand}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      ctx.stderr.write(`${error.message}\n\n${MUSIC_VIDEO_USAGE}\n`);
      return 2;
    }
    const message = error instanceof MissingToolError ? error.message : error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    return 1;
  }
}
