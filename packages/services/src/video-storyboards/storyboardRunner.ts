// Sequential last-frame-conditioned shot generation and final clip join runners for
// VideoStoryboardHost (specs/video-storyboards-row2643.md).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { StoryboardShot, VideoStoryboard } from "@orvlet/shared";
import { MovieCancelledError, sha256OfFile, type MovieTools } from "../movie-projects/movieMedia.js";
import type { MovieRoute } from "../movie-projects/movieRoutes.js";
import { extractLastFramePng, joinStoryboardClips } from "./storyboardMedia.js";
import {
  resolveExistingWorkspaceFile,
  saveStoryboardRecord,
  storyboardDirPath,
  toWorkspaceRelativePosix,
  writeAtomicPrivateFile,
} from "./storyboardStore.js";

function stableShotSeed(storyboardId: string, shotId: string, seedBase: number): number {
  const hash = createHash("sha256").update(`${storyboardId}\u0000${shotId}\u0000${seedBase}`).digest();
  return hash.readUInt32BE(0) % 2_147_483_647;
}

export function isStoryboardAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof MovieCancelledError) return true;
  return error instanceof Error && (error.name === "AbortError" || /cancel|abort/iu.test(error.message));
}

function clearOptionalError(storyboard: VideoStoryboard): VideoStoryboard {
  const { error: _error, ...rest } = storyboard;
  return rest;
}

function clearActiveShot(storyboard: VideoStoryboard): VideoStoryboard {
  const { activeShotId: _active, ...rest } = storyboard;
  return rest;
}

function clearShotError(shot: StoryboardShot): StoryboardShot {
  const { error: _error, ...rest } = shot;
  return rest;
}

export interface RunGenerationInput {
  root: string;
  starting: VideoStoryboard;
  route: MovieRoute;
  routeLabel: string;
  startIndex: number;
  endIndex: number;
  initialFrameAbs: string | null;
  initialFrameRel: string | null;
  initialFrameSha: string | null;
  seedBase: number;
  getTools: () => Promise<MovieTools>;
  now: () => Date;
  signal: AbortSignal;
}

export async function runStoryboardGeneration(input: RunGenerationInput): Promise<void> {
  const tools = await input.getTools();
  const sbDir = storyboardDirPath(input.root, input.starting.id);
  let state: VideoStoryboard = input.starting;

  for (let index = input.startIndex; index <= input.endIndex; index += 1) {
    const shot = state.shots[index]!;
    const shotSnapshot: StoryboardShot = { ...shot, continuity: { ...shot.continuity } };
    const shotDir = join(sbDir, "shots", shot.id);
    await mkdir(shotDir, { recursive: true, mode: 0o700 });
    const partialClipPath = join(shotDir, `clip.${randomBytes(4).toString("hex")}.partial.mp4`);
    const finalClipPath = join(shotDir, "clip.mp4");
    const finalFramePath = join(shotDir, "last-frame.png");

    let conditioningShotId: string | null = null;
    let conditioningFrameRel: string | null = null;
    let conditioningFrameAbs: string | null = null;
    let conditioningFrameSha: string | null = null;

    if (index === 0) {
      if (input.initialFrameAbs && input.initialFrameRel && input.initialFrameSha) {
        conditioningFrameAbs = input.initialFrameAbs;
        conditioningFrameRel = input.initialFrameRel;
        conditioningFrameSha = input.initialFrameSha;
      }
    } else {
      const predecessor = state.shots[index - 1]!;
      if (!predecessor.lastFramePath || !predecessor.lastFrameSha256) {
        throw new Error(`Shot ${index} has no extracted last frame to condition Shot ${index + 1}.`);
      }
      const resolvedPrevFrame = await resolveExistingWorkspaceFile(
        input.root,
        predecessor.lastFramePath,
        `last frame of shot ${index}`,
      );
      const actualSha = await sha256OfFile(resolvedPrevFrame);
      if (actualSha !== predecessor.lastFrameSha256) {
        throw new Error(`The last frame of Shot ${index} changed on disk; regenerate Shot ${index} first.`);
      }
      conditioningShotId = predecessor.id;
      conditioningFrameRel = predecessor.lastFramePath;
      conditioningFrameAbs = resolvedPrevFrame;
      conditioningFrameSha = actualSha;
    }

    const updateShot = (nextShot: StoryboardShot, extra: Partial<VideoStoryboard> = {}) => {
      state = {
        ...state,
        ...extra,
        shots: state.shots.map((item, i) => (i === index ? nextShot : item)),
        updatedAt: input.now().toISOString(),
      };
    };

    updateShot(
      { ...clearShotError(shot), status: "generating" },
      {
        status: "generating",
        activeShotId: shot.id,
        progressMessage: conditioningShotId
          ? `Generating shot ${index + 1}/${state.shots.length} (${shot.id}) conditioned from shot ${index} last frame…`
          : `Generating shot ${index + 1}/${state.shots.length} (${shot.id})…`,
      },
    );
    await saveStoryboardRecord(input.root, state);

    try {
      if (input.signal.aborted) throw new MovieCancelledError();
      await input.route.generate({
        prompt: shot.prompt,
        durationSeconds: shot.durationSeconds,
        width: state.width,
        height: state.height,
        fps: state.fps,
        seed: stableShotSeed(state.id, shot.id, input.seedBase),
        referenceImages: conditioningFrameAbs ? [conditioningFrameAbs] : [],
        outPath: partialClipPath,
        signal: input.signal,
      });
      if (input.signal.aborted) throw new MovieCancelledError();
      const clipStat = await stat(partialClipPath).catch(() => null);
      if (!clipStat?.isFile() || clipStat.size === 0) {
        throw new Error(`${input.routeLabel} did not produce a clip for shot ${shot.id}.`);
      }
      const extracted = await extractLastFramePng({
        tools,
        videoPath: partialClipPath,
        outPath: finalFramePath,
        signal: input.signal,
      });
      if (input.signal.aborted) throw new MovieCancelledError();
      await rename(partialClipPath, finalClipPath);
      const clipSha256 = await sha256OfFile(finalClipPath);
      updateShot({
        ...clearShotError(shot),
        status: "ready",
        clipPath: toWorkspaceRelativePosix(input.root, finalClipPath),
        clipSha256,
        clipBytes: clipStat.size,
        lastFramePath: toWorkspaceRelativePosix(input.root, finalFramePath),
        lastFrameSha256: extracted.sha256,
        continuity: {
          conditionedFromShotId: conditioningShotId,
          conditionedFromFramePath: conditioningFrameRel,
          conditionedFromFrameSha256: conditioningFrameSha,
        },
        generatedAt: input.now().toISOString(),
      });
      await saveStoryboardRecord(input.root, state);
    } catch (error) {
      await rm(partialClipPath, { force: true }).catch(() => undefined);
      if (!shotSnapshot.lastFramePath) {
        await rm(finalFramePath, { force: true }).catch(() => undefined);
      }
      const canceled = isStoryboardAbortError(error, input.signal);
      const message = canceled
        ? "Generation canceled; partial files were removed."
        : error instanceof Error
          ? error.message
          : String(error);
      const rolledBackShot: StoryboardShot = canceled
        ? { ...clearShotError(shotSnapshot), status: shotSnapshot.clipPath ? shotSnapshot.status : "canceled" }
        : { ...shotSnapshot, status: "failed", error: message.slice(0, 1000) };
      const cleaned = clearActiveShot(clearOptionalError(state));
      state = {
        ...cleaned,
        status: canceled ? "canceled" : "failed",
        progressMessage: canceled ? message : `Failed at shot ${index + 1} of ${state.shots.length}.`,
        ...(canceled ? {} : { error: message.slice(0, 1000) }),
        shots: state.shots.map((item, i) => (i === index ? rolledBackShot : item)),
        updatedAt: input.now().toISOString(),
      };
      await saveStoryboardRecord(input.root, state);
      return;
    }
  }

  const allReady = state.shots.every((shot) => shot.status === "ready");
  const cleaned = clearActiveShot(clearOptionalError(state));
  state = {
    ...cleaned,
    status: allReady ? "ready" : "draft",
    progressMessage: allReady
      ? `All ${state.shots.length} shots generated with last-frame continuity. Reorder shots if needed, then join final clip.`
      : `Updated shot ${input.startIndex + 1}.`,
    updatedAt: input.now().toISOString(),
  };
  await saveStoryboardRecord(input.root, state);
}

export interface RunJoinInput {
  root: string;
  starting: VideoStoryboard;
  resolvedClips: readonly { shotId: string; clipPath: string; durationSeconds: number; clipSha256: string }[];
  getTools: () => Promise<MovieTools>;
  now: () => Date;
  signal: AbortSignal;
}

export async function runStoryboardJoin(input: RunJoinInput): Promise<void> {
  const tools = await input.getTools();
  const sbDir = storyboardDirPath(input.root, input.starting.id);
  const renderId = `final-${randomBytes(4).toString("hex")}`;
  const outAbs = join(sbDir, "renders", `${renderId}.mp4`);
  const provenanceAbs = join(sbDir, "renders", `${renderId}.provenance.json`);
  try {
    const joined = await joinStoryboardClips({
      tools,
      clips: input.resolvedClips,
      width: input.starting.width,
      height: input.starting.height,
      fps: input.starting.fps,
      outPath: outAbs,
      signal: input.signal,
    });
    const renderedAt = input.now().toISOString();
    const outRel = toWorkspaceRelativePosix(input.root, outAbs);
    const provenanceRel = toWorkspaceRelativePosix(input.root, provenanceAbs);
    const provenance = {
      schema: 1,
      storyboardId: input.starting.id,
      title: input.starting.title,
      story: input.starting.story,
      routeId: input.starting.routeId,
      renderedAt,
      outputPath: outRel,
      sha256: joined.sha256,
      bytes: joined.bytes,
      frames: joined.frames,
      durationSeconds: joined.durationSeconds,
      width: joined.width,
      height: joined.height,
      fps: joined.fps,
      shotOrder: input.resolvedClips.map((clip) => clip.shotId),
      shots: input.starting.shots.map((shot) => ({
        id: shot.id,
        title: shot.title,
        prompt: shot.prompt,
        durationSeconds: shot.durationSeconds,
        clipPath: shot.clipPath,
        clipSha256: shot.clipSha256,
        lastFramePath: shot.lastFramePath,
        lastFrameSha256: shot.lastFrameSha256,
        continuity: shot.continuity,
      })),
    };
    await writeAtomicPrivateFile(provenanceAbs, `${JSON.stringify(provenance, null, 2)}\n`);
    const finished: VideoStoryboard = {
      ...clearOptionalError(input.starting),
      status: "ready",
      progressMessage: `Joined ${input.resolvedClips.length} shots (${joined.durationSeconds.toFixed(1)} s, ${joined.frames} frames).`,
      finalClip: {
        path: outRel,
        provenancePath: provenanceRel,
        sha256: joined.sha256,
        bytes: joined.bytes,
        durationSeconds: joined.durationSeconds,
        frames: joined.frames,
        width: joined.width,
        height: joined.height,
        fps: joined.fps,
        shotOrder: input.resolvedClips.map((clip) => clip.shotId),
        shotClipSha256s: input.resolvedClips.map((clip) => clip.clipSha256),
        renderedAt,
      },
      updatedAt: renderedAt,
    };
    await saveStoryboardRecord(input.root, finished);
  } catch (error) {
    await rm(outAbs, { force: true }).catch(() => undefined);
    await rm(provenanceAbs, { force: true }).catch(() => undefined);
    const canceled = isStoryboardAbortError(error, input.signal);
    const message = canceled
      ? "Final clip join canceled; partial files were removed."
      : error instanceof Error
        ? error.message
        : String(error);
    const settled: VideoStoryboard = {
      ...clearOptionalError(input.starting),
      status: canceled ? "canceled" : "failed",
      progressMessage: canceled ? message : "Final clip join failed.",
      ...(canceled ? {} : { error: message.slice(0, 1000) }),
      updatedAt: input.now().toISOString(),
    };
    await saveStoryboardRecord(input.root, settled);
  }
}
