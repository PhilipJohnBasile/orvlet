// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet sound generate --route runner:<id> | local:tool:<id>` (specs/sound-timeline.md, "Media tool
// routes"): an audio route of the user's media route file (specs/media-tool-routes.md) on this Mac or
// on a runner the user owns. The job is written before any work and finished exactly once; a runner
// job is cancelled on the runner when the command is interrupted. The tool must return mono 16-bit
// PCM at the project rate; nothing is resampled or downmixed here.
import {
  LOCAL_TOOL_ROUTE_PREFIX,
  RUNNER_TOOL_ROUTE_PREFIX,
  toolRouteId,
  type ToolRouteConfig,
} from "@orvlet/shared/media-tool-routes";
import {
  MediaToolCancelledError,
  cancelRunnerMediaJob,
  fetchRunnerMediaOutput,
  loadMediaToolRoutes,
  mediaToolRoutesPath,
  readRunnerMediaJob,
  runLocalMediaTool,
  startRunnerMediaJob,
  type MediaToolRunResult,
  type RunnerMediaJobRef,
} from "@orvlet/shared/node/media-tools";
import { measureLoudness } from "@orvlet/shared/sound-loudness";
import type { SoundAsset, SoundJob, SoundProject } from "@orvlet/shared/sound-project";
import { SOUND_LOOP_SEAM_LIMIT, loopSeamDeltaRatio } from "@orvlet/shared/sound-synth";
import { decodeWavMono16, measureLevels } from "@orvlet/shared/sound-wav";
import { SoundRefusal } from "./sound-refusal.js";
import { SoundUsageError, numberOption, type SoundCommandContext, type SoundOptions } from "./sound-context.js";
import { loadProject, nextId, saveProject, sha256Hex, writeAsset } from "./sound-store.js";

export function isToolSoundRoute(route: string | undefined): route is string {
  return Boolean(route && (route.startsWith(RUNNER_TOOL_ROUTE_PREFIX) || route.startsWith(LOCAL_TOOL_ROUTE_PREFIX)));
}

const POLL_MS = 2_000;

interface Sample {
  id: string;
  license: string;
  source: string;
  sha256: string;
}

function reportSamples(report: Record<string, unknown> | undefined): Sample[] {
  const samples = Array.isArray(report?.samples) ? report.samples : [];
  return samples
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => ({ id: String(entry.id ?? ""), license: String(entry.license ?? ""), source: String(entry.source ?? ""), sha256: String(entry.sha256 ?? "") }))
    .filter((entry) => /^[0-9a-f]{64}$/u.test(entry.sha256))
    .slice(0, 16);
}

async function runOnRunner(
  context: SoundCommandContext,
  route: Extract<ToolRouteConfig, { on: "runner" }>,
  request: Parameters<typeof startRunnerMediaJob>[2],
  signal: AbortSignal,
): Promise<MediaToolRunResult> {
  const host = { env: context.env ?? process.env };
  const started = await startRunnerMediaJob(host, route, request, [], { signal });
  const ref: RunnerMediaJobRef = { id: started.id, identity: started.identity };
  context.stderr.write(`Started ${ref.id} on ${ref.identity}.\n`);
  for (;;) {
    if (signal.aborted) {
      const outcome = await cancelRunnerMediaJob(host, route, ref).catch((error: unknown) => ({ outcome: `unknown (${String(error)})` }));
      if (outcome.outcome !== "cancelled" && outcome.outcome !== "already-finished") {
        throw new Error(`Interrupted here, but the runner did not confirm that ${ref.id} stopped: ${outcome.outcome}.`);
      }
      throw new MediaToolCancelledError(`Canceled; ${ref.id} was stopped on the runner.`);
    }
    const status = await readRunnerMediaJob(host, route, ref, "audio");
    if (status.state === "succeeded") {
      const outputs = [];
      for (const output of status.outputs) outputs.push({ fileName: output.name, mime: output.mime, bytes: await fetchRunnerMediaOutput(host, route, ref, output) });
      return { outputs, ...(status.report ? { report: status.report } : {}) };
    }
    if (status.state === "failed") throw new Error(status.message);
    if (status.state === "canceled") throw new MediaToolCancelledError("The job was canceled on the runner.");
    if (status.state === "missing") throw new Error(`The runner has no folder for ${ref.id}.`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, POLL_MS);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}

export async function runToolSoundGenerate(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const now = context.now ?? (() => new Date());
  const routeId = values.route!;
  const path = mediaToolRoutesPath(context.env ?? process.env);
  const loaded = await loadMediaToolRoutes(path);
  if (loaded.problem) throw new SoundRefusal(loaded.problem);
  const route = loaded.file.routes.find((candidate) => toolRouteId(candidate) === routeId);
  if (!route) throw new SoundRefusal(`No media tool route ${routeId} in ${path}.`);
  const capability = route.modalities.audio;
  if (!capability) throw new SoundRefusal(`${routeId} does not make audio.`);
  if (values.endpoint) throw new SoundRefusal(`Route ${routeId} cannot be combined with --endpoint.`);
  const prompt = values.prompt?.trim();
  if (!prompt) throw new SoundRefusal(`${routeId} needs --prompt (the description of the sound).`);
  if (prompt.length > 2000) throw new SoundRefusal("The prompt is longer than 2000 characters.");
  const duration = numberOption(values.duration, "--duration");
  if (!(duration > 0) || (capability.maxDurationSeconds !== undefined && duration > capability.maxDurationSeconds) || (capability.minDurationSeconds !== undefined && duration < capability.minDurationSeconds)) {
    throw new SoundRefusal(`${routeId} makes ${capability.minDurationSeconds ?? 0}-${capability.maxDurationSeconds ?? "?"} s of audio; ${duration} s was requested.`);
  }
  const seed = numberOption(values.seed, "--seed", 1);
  if (!Number.isInteger(seed)) throw new SoundUsageError("--seed must be an integer.");
  const loop = values.loop === true;
  if (route.on === "runner" && values["accept-upload"] !== true) {
    throw new SoundRefusal(`The prompt would be sent to ${route.expectedIdentity}. Pass --accept-upload to confirm.`);
  }
  const { project } = await loadProject(dir);
  const kind = values.kind ?? "tool";
  const id = values.id ?? nextId(project.assets.map((asset) => asset.id), kind.replace(/[^a-z0-9-]/gu, "-") || "tool");
  if (project.assets.some((asset) => asset.id === id)) throw new SoundRefusal(`Asset "${id}" already exists.`);
  const settings = { sampleRate: project.sampleRate, seed, loop, ...(values.kind ? { kind: values.kind } : {}) };
  const uploadedBytes = route.on === "runner" ? Buffer.byteLength(JSON.stringify({ prompt, durationSeconds: duration, settings })) : 0;
  const job: SoundJob = {
    id: nextId(project.jobs.map((candidate) => candidate.id), "job"),
    route: routeId,
    state: "running",
    request: { kind, durationSeconds: duration, loop, seed, prompt, ...(route.on === "runner" ? { runnerIdentity: route.expectedIdentity } : {}) },
    ...(route.on === "runner"
      ? { billing: { scope: `your own runner ${route.expectedIdentity}; Orvlet bills nothing`, estimatedCostUsd: 0, chargedCostUsd: null, uploadedBytes } }
      : {}),
    requestedAt: now().toISOString(),
  };
  const running: SoundProject = { ...project, jobs: [...project.jobs, job] };
  await saveProject(dir, running);
  const controller = new AbortController();
  const outer = context.signal;
  if (outer?.aborted) controller.abort();
  else outer?.addEventListener("abort", () => controller.abort(), { once: true });
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  const finish = (patch: Partial<SoundJob>, extra?: Partial<SoundProject>) =>
    saveProject(dir, { ...running, ...extra, jobs: running.jobs.map((candidate) => (candidate.id === job.id ? { ...job, ...patch, finishedAt: now().toISOString() } : candidate)) });
  try {
    const request = { modality: "audio" as const, prompt, durationSeconds: duration, count: 1, settings };
    const result = route.on === "runner"
      ? await runOnRunner(context, route, request, controller.signal)
      : await runLocalMediaTool({ route, request: { jobId: job.id, ...request }, inputs: [], signal: controller.signal, ...(context.env ? { env: context.env } : {}) });
    const output = result.outputs[0]!;
    const decoded = decodeWavMono16(output.bytes);
    if (decoded.sampleRate !== project.sampleRate) throw new Error(`The tool returned ${decoded.sampleRate} Hz; the project is ${project.sampleRate} Hz.`);
    const seam = loopSeamDeltaRatio(decoded.samples);
    const loopable = loop && seam <= SOUND_LOOP_SEAM_LIMIT;
    const levels = measureLevels(decoded.samples);
    const samples = reportSamples(result.report);
    const generator = typeof result.report?.generator === "string" ? result.report.generator : null;
    const asset: SoundAsset = {
      id,
      file: `assets/${id}.wav`,
      sha256: sha256Hex(output.bytes),
      bytes: output.bytes.byteLength,
      samples: decoded.samples.length,
      durationSeconds: decoded.samples.length / project.sampleRate,
      peakDbfs: levels.peakDbfs,
      rmsDbfs: levels.rmsDbfs,
      integratedLufs: measureLoudness(decoded.samples, project.sampleRate).integratedLufs,
      loopable,
      ...(loopable ? { loop: { seamDeltaRatio: Math.round(seam * 1000) / 1000, crossfadeSeconds: Number(result.report?.loopCrossfadeSeconds ?? 0) || 0 } } : {}),
      source: { route: routeId, kind, prompt, seed, settings: { durationSeconds: duration, sampleRate: project.sampleRate, loopRequested: loop, ...(typeof result.report?.soundKind === "string" ? { toolKind: result.report.soundKind } : {}) } },
      provenance: {
        routeId,
        model: generator ?? route.model,
        license: `${route.license}${samples.length ? `; samples ${[...new Set(samples.map((sample) => sample.license))].join(", ")}` : ""}`,
        ...(route.on === "runner" ? { runnerIdentity: route.expectedIdentity, declaredCostUsd: 0 } : {}),
        ...(samples.length ? { samples } : {}),
      },
      createdAt: now().toISOString(),
    };
    await writeAsset(dir, asset.file, output.bytes);
    const next = { ...running, assets: [...running.assets, asset] };
    await saveProject(dir, { ...next, jobs: next.jobs.map((candidate) => (candidate.id === job.id ? { ...job, state: "completed" as const, assetId: id, finishedAt: now().toISOString() } : candidate)) });
    context.stdout.write(
      `Generated ${id} with ${route.label}${route.on === "runner" ? ` on ${route.expectedIdentity}` : " on this Mac"}: ${asset.durationSeconds.toFixed(3)} s, peak ${asset.peakDbfs} dBFS, RMS ${asset.rmsDbfs} dBFS${loopable ? `, loop seam ratio ${asset.loop!.seamDeltaRatio}` : ""}\n  ${asset.file}  sha256 ${asset.sha256}\n${samples.length ? `  CC0 samples: ${samples.map((sample) => sample.id).join(", ")}\n` : ""}`,
    );
    if (loop && !loopable) context.stdout.write(`  Warning: the returned audio is not seamless (seam ratio ${seam.toFixed(2)} > ${SOUND_LOOP_SEAM_LIMIT}); it is stored as a non-looping asset.\n`);
    return 0;
  } catch (error) {
    const canceled = error instanceof MediaToolCancelledError;
    await finish({ state: canceled ? "canceled" : "failed", error: String(error instanceof Error ? error.message : error).slice(0, 1_000) });
    if (canceled) {
      context.stderr.write(`${error.message}\n`);
      return 130;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}
