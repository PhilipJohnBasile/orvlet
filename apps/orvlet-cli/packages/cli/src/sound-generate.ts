// `orvlet sound generate` (specs/sound-timeline.md "Routes", "External contract"). A job is written
// before work starts and finished exactly once. A refused request writes nothing; a failed or
// canceled job leaves no asset and no replacement clip.
import { SOUND_EXTERNAL_ROUTE, SOUND_MODEL_ROUTE, SOUND_PROCEDURAL_ROUTE, SoundRouteError, admitProceduralRequest } from "@orvlet/shared/sound-routes";
import { SOUND_ID_PATTERN, type SoundAsset, type SoundJob, type SoundProject } from "@orvlet/shared/sound-project";
import { SOUND_LOOP_SEAM_LIMIT, SOUND_MAX_SECONDS, SOUND_MIN_SECONDS, loopSeamDeltaRatio, synthesize, type SoundKind } from "@orvlet/shared/sound-synth";
import { measureLoudness } from "@orvlet/shared/sound-loudness";
import { SoundWavError, decodeWavMono16, encodeWavMono16, measureLevels, quantize16 } from "@orvlet/shared/sound-wav";
import { SoundRefusal } from "./sound-refusal.js";
import { runModelGenerate } from "./sound-model.js";
import { isToolSoundRoute, runToolSoundGenerate } from "./sound-tool-route.js";
import { SoundExternalError, fetchCapabilities, generateExternal, normalizeEndpoint } from "./sound-external.js";
import { SoundUsageError, numberOption, type SoundCommandContext, type SoundOptions } from "./sound-context.js";
import { loadProject, nextId, saveProject, sha256Hex, writeAsset } from "./sound-store.js";

export { SoundRefusal };

function finishJob(project: SoundProject, job: SoundJob): SoundProject {
  return { ...project, jobs: project.jobs.map((candidate) => (candidate.id === job.id ? job : candidate)) };
}

async function recordAsset(dir: string, project: SoundProject, asset: SoundAsset, wav: Uint8Array, job: SoundJob): Promise<SoundProject> {
  await writeAsset(dir, asset.file, wav);
  const next = finishJob({ ...project, assets: [...project.assets, asset] }, { ...job, state: "completed", assetId: asset.id });
  await saveProject(dir, next);
  return next;
}

const lufsText = (value: number | null | undefined) => (value === null || value === undefined ? "loudness silent" : `${value} LUFS`);

function checkedId(value: string | undefined): string | undefined {
  if (value !== undefined && !SOUND_ID_PATTERN.test(value)) throw new SoundUsageError(`--id must match ${SOUND_ID_PATTERN.source}.`);
  return value;
}

function assetFrom(wav: Uint8Array, samples: Float32Array, rate: number, id: string, fields: Pick<SoundAsset, "source" | "provenance" | "loopable" | "loop">, now: Date): SoundAsset {
  const levels = measureLevels(samples);
  return {
    id,
    file: `assets/${id}.wav`,
    sha256: sha256Hex(wav),
    bytes: wav.byteLength,
    samples: samples.length,
    durationSeconds: samples.length / rate,
    peakDbfs: levels.peakDbfs,
    rmsDbfs: levels.rmsDbfs,
    integratedLufs: measureLoudness(samples, rate).integratedLufs,
    createdAt: now.toISOString(),
    ...fields,
  };
}

export async function runGenerate(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const now = context.now ?? (() => new Date());
  if (values.route === SOUND_MODEL_ROUTE) return await runModelGenerate(context, dir, values);
  if (isToolSoundRoute(values.route)) return await runToolSoundGenerate(context, dir, values);
  const { project } = await loadProject(dir);
  const external = values.endpoint !== undefined || values.route === SOUND_EXTERNAL_ROUTE;
  const route = values.route ?? (external ? SOUND_EXTERNAL_ROUTE : SOUND_PROCEDURAL_ROUTE);
  const duration = numberOption(values.duration, "--duration");
  const seed = numberOption(values.seed, "--seed", 1);
  if (!Number.isInteger(seed)) throw new SoundUsageError("--seed must be an integer.");
  const loop = values.loop === true;
  const prompt = values.prompt?.trim();
  const out = (text: string) => context.stdout.write(text);
  if (!external || route !== SOUND_EXTERNAL_ROUTE) {
    if (route === SOUND_EXTERNAL_ROUTE || values.endpoint) throw new SoundRefusal(`Route ${route} cannot be combined with --endpoint.`);
    try {
      admitProceduralRequest({ route, kind: values.kind, durationSeconds: duration, loop, seed });
    } catch (error) {
      if (error instanceof SoundRouteError) throw new SoundRefusal(error.message);
      throw error;
    }
    const kind = values.kind as SoundKind;
    const startedAt = now();
    const id = checkedId(values.id) ?? nextId(project.assets.map((asset) => asset.id), kind);
    if (project.assets.some((asset) => asset.id === id)) throw new SoundRefusal(`Asset "${id}" already exists.`);
    const job: SoundJob = { id: nextId(project.jobs.map((candidate) => candidate.id), "job"), route, state: "running", request: { kind, durationSeconds: duration, seed, loop, ...(prompt ? { prompt } : {}) }, requestedAt: startedAt.toISOString() };
    await saveProject(dir, { ...project, jobs: [...project.jobs, job] });
    const running = { ...project, jobs: [...project.jobs, job] };
    try {
      const result = synthesize({ kind, durationSeconds: duration, seed, sampleRate: project.sampleRate });
      const wav = encodeWavMono16(quantize16(result.samples).pcm, project.sampleRate);
      const stored = decodeWavMono16(wav).samples;
      const asset = assetFrom(wav, stored, project.sampleRate, id, {
        loopable: result.loopable,
        ...(result.loop ? { loop: { seamDeltaRatio: Math.round(loopSeamDeltaRatio(stored) * 1000) / 1000, crossfadeSeconds: result.loop.crossfadeSeconds } } : {}),
        source: { route, kind, ...(prompt ? { prompt } : {}), seed, settings: { durationSeconds: duration, sampleRate: project.sampleRate, loop } },
        provenance: { routeId: route, model: null, license: "Generated by Orvlet procedural DSP; no third-party model or sample" },
      }, startedAt);
      await recordAsset(dir, running, asset, wav, { ...job, finishedAt: now().toISOString() });
      out(`Generated ${asset.id}: ${asset.durationSeconds.toFixed(3)} s, peak ${asset.peakDbfs} dBFS, RMS ${asset.rmsDbfs} dBFS, ${lufsText(asset.integratedLufs)}${asset.loop ? `, loop seam ratio ${asset.loop.seamDeltaRatio}` : ""}\n  ${asset.file}  sha256 ${asset.sha256}\n  route ${route} (deterministic DSP, not a learned model)\n`);
      return 0;
    } catch (error) {
      await saveProject(dir, finishJob(running, { ...job, state: "failed", error: String(error instanceof Error ? error.message : error).slice(0, 500), finishedAt: now().toISOString() }));
      throw error;
    }
  }
  return await runExternal(context, dir, project, { duration, seed, loop, prompt, values });
}

async function runExternal(
  context: SoundCommandContext,
  dir: string,
  project: SoundProject,
  options: { duration: number; seed: number; loop: boolean; prompt: string | undefined; values: SoundOptions },
): Promise<number> {
  const { duration, loop, prompt, values } = options;
  const now = context.now ?? (() => new Date());
  if (!values.endpoint) throw new SoundRefusal("The external route needs --endpoint.");
  if (!prompt) throw new SoundRefusal("The external route needs --prompt (the text that is sent).");
  if (values["accept-upload"] !== true) throw new SoundRefusal("The prompt text would leave this machine. Pass --accept-upload to confirm.");
  const budget = numberOption(values["max-cost-usd"], "--max-cost-usd");
  if (budget < 0) throw new SoundUsageError("--max-cost-usd cannot be negative.");
  const apiKeyName = values["api-key-env"];
  const apiKey = apiKeyName ? context.env?.[apiKeyName] : undefined;
  if (apiKeyName && !apiKey) throw new SoundRefusal(`Environment variable ${apiKeyName} is not set.`);
  const controller = new AbortController();
  const outer = context.signal;
  if (outer?.aborted) controller.abort(outer.reason);
  else outer?.addEventListener("abort", () => controller.abort(outer.reason), { once: true });
  const onSigint = () => controller.abort(new Error("SIGINT"));
  process.once("SIGINT", onSigint);
  try {
    const endpoint = normalizeEndpoint(values.endpoint);
    const external = {
      endpoint,
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: context.fetchImpl ?? fetch,
      signal: controller.signal,
      timeoutMs: Math.round(numberOption(values["timeout-s"], "--timeout-s", 120) * 1000),
    };
    if (!(duration >= SOUND_MIN_SECONDS)) throw new SoundRefusal(`Duration must be at least ${SOUND_MIN_SECONDS} seconds.`);
    const capabilities = await fetchCapabilities(external);
    if (duration > capabilities.maxDurationSeconds) throw new SoundRefusal(`The endpoint's declared maximum is ${capabilities.maxDurationSeconds} s; ${duration} s was requested. Nothing was uploaded.`);
    if (duration > SOUND_MAX_SECONDS) throw new SoundRefusal(`Duration cannot exceed ${SOUND_MAX_SECONDS} seconds.`);
    if (loop && !capabilities.loop) throw new SoundRefusal("The endpoint declares no loop control; refusing instead of looping on this side. Nothing was uploaded.");
    if (capabilities.sampleRate !== project.sampleRate) throw new SoundRefusal(`The endpoint produces ${capabilities.sampleRate} Hz; the project is ${project.sampleRate} Hz. No resampling is done.`);
    const estimate = Math.round(capabilities.costPerSecondUsd * duration * 1e6) / 1e6;
    if (estimate > budget) throw new SoundRefusal(`Declared cost ${estimate} USD (scope: ${capabilities.billingScope}) exceeds --max-cost-usd ${budget}. Nothing was uploaded.`);
    const kind = values.kind ?? "external";
    const id = checkedId(values.id) ?? nextId(project.assets.map((asset) => asset.id), kind);
    if (project.assets.some((asset) => asset.id === id)) throw new SoundRefusal(`Asset "${id}" already exists.`);
    const uploadedBytes = Buffer.byteLength(JSON.stringify({ prompt, durationSeconds: duration, loop }));
    const job: SoundJob = {
      id: nextId(project.jobs.map((candidate) => candidate.id), "job"),
      route: SOUND_EXTERNAL_ROUTE,
      state: "running",
      request: { kind, durationSeconds: duration, loop, prompt, endpointHost: endpoint.host },
      billing: { scope: capabilities.billingScope, estimatedCostUsd: estimate, chargedCostUsd: null, uploadedBytes },
      requestedAt: now().toISOString(),
    };
    const running = { ...project, jobs: [...project.jobs, job] };
    await saveProject(dir, running);
    try {
      const result = await generateExternal(external, { prompt, durationSeconds: duration, loop });
      const decoded = decodeWavMono16(result.wav);
      if (decoded.sampleRate !== project.sampleRate) throw new SoundExternalError(`The returned WAV is ${decoded.sampleRate} Hz; the project is ${project.sampleRate} Hz.`, "failed");
      const seam = loopSeamDeltaRatio(decoded.samples);
      const loopable = loop && seam <= SOUND_LOOP_SEAM_LIMIT;
      const asset = assetFrom(result.wav, decoded.samples, project.sampleRate, id, {
        loopable,
        ...(loopable ? { loop: { seamDeltaRatio: Math.round(seam * 1000) / 1000, crossfadeSeconds: 0 } } : {}),
        source: { route: SOUND_EXTERNAL_ROUTE, kind, prompt, settings: { durationSeconds: duration, loopRequested: loop, endpointHost: endpoint.host, ...(result.requestId ? { requestId: result.requestId } : {}) } },
        provenance: { routeId: SOUND_EXTERNAL_ROUTE, model: null, license: "Unknown: set by the endpoint operator; not verified by Orvlet", providerHost: endpoint.host, declaredCostUsd: estimate },
      }, now());
      await recordAsset(dir, running, asset, result.wav, {
        ...job,
        finishedAt: now().toISOString(),
        billing: { scope: capabilities.billingScope, estimatedCostUsd: estimate, chargedCostUsd: result.chargedCostUsd, uploadedBytes },
      });
      context.stdout.write(`Generated ${asset.id} through ${endpoint.host}: ${asset.durationSeconds.toFixed(3)} s, peak ${asset.peakDbfs} dBFS, RMS ${asset.rmsDbfs} dBFS, ${lufsText(asset.integratedLufs)}\n  declared cost ${estimate} USD${result.chargedCostUsd === null ? "" : `, charged ${result.chargedCostUsd} USD`} (scope: ${capabilities.billingScope})\n`);
      if (loop && !loopable) context.stdout.write(`  Warning: the returned audio is not seamless (seam ratio ${seam.toFixed(2)} > ${SOUND_LOOP_SEAM_LIMIT}); it is stored as a non-looping asset.\n`);
      return 0;
    } catch (error) {
      const canceled = error instanceof SoundExternalError && error.kind === "canceled";
      const message = error instanceof Error ? error.message : String(error);
      const billing = { scope: capabilities.billingScope, estimatedCostUsd: estimate, chargedCostUsd: null, uploadedBytes, note: canceled ? "Canceled after the request was sent; the provider may already have started billing." : "No charge was reported." };
      await saveProject(dir, finishJob(running, { ...job, state: canceled ? "canceled" : "failed", error: message.slice(0, 500), billing, finishedAt: now().toISOString() }));
      if (error instanceof SoundWavError) throw new SoundRefusal(`The endpoint returned an unusable WAV (${message}); the job is recorded as failed and no clip was added.`);
      throw error;
    }
  } catch (error) {
    if (error instanceof SoundExternalError && error.kind === "refused") throw new SoundRefusal(error.message);
    throw error;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}
