// `orvlet sound` (specs/sound-timeline.md): timed sound effects and ambience in a local project.
// Local files only; the generator is deterministic DSP. External generation needs an explicit
// endpoint, upload acceptance and a budget. No model runtime starts.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { measureLoudness } from "@orvlet/shared/sound-loudness";
import { buildSoundManifest, finalizeMix, levelsAgree, loudnessAgree, renderMix, SoundMixError } from "@orvlet/shared/sound-mix";
import { SOUND_DEFAULT_SAMPLE_RATE, SOUND_ID_PATTERN, validateSoundProject, type SoundClip, type SoundProject } from "@orvlet/shared/sound-project";
import { SoundRouteError, listSoundRoutes } from "@orvlet/shared/sound-routes";
import { renderTimelineSvg, renderTimelineText } from "@orvlet/shared/sound-timeline-view";
import { SOUND_SAMPLE_RATES, SoundWavError, decodeWavMono16, encodeWavMono16, measureLevels } from "@orvlet/shared/sound-wav";
import { SOUND_EXIT_USAGE, SoundUsageError, numberOption, type SoundCommandContext, type SoundOptions } from "./sound-context.js";
import { runSoundSession } from "./sound-session.js";
import { SoundExternalError } from "./sound-external.js";
import { SoundRefusal, runGenerate } from "./sound-generate.js";
import { SoundStoreError, createProject, loadProject, nextId, projectPaths, readAsset, saveProject, sha256Hex } from "./sound-store.js";

export type { SoundCommandContext } from "./sound-context.js";

const USAGE = `Usage:
  orvlet sound new <dir> --name <text> [--rate 44100|48000]
  orvlet sound routes [--json]
  orvlet sound generate <dir> --kind <kind> --duration <s> [--seed <n>] [--loop] [--id <asset>] [--prompt <text>]
  orvlet sound generate <dir> --endpoint <url> --prompt <text> --duration <s> --accept-upload --max-cost-usd <n>
                             [--loop] [--kind <label>] [--api-key-env <NAME>] [--timeout-s <n>]
  orvlet sound generate <dir> --route mlx.moss-soundeffect/1 --prompt <text> --duration <s> --model-dir <dir> --codec-dir <dir>
                             [--python <exe>] [--seed <n>] [--kind <label>] [--id <asset>]
  orvlet sound generate <dir> --route runner:<id>|local:tool:<id> --prompt <text> --duration <s> [--loop] [--kind <k>] [--accept-upload]
  orvlet sound session <dir> --python <exe> --model-dir <dir> --codec-dir <dir> --accept-immutable-models [--idle-s <n>]
  orvlet sound preview <dir> --asset <id> [--json]
  orvlet sound track <dir> --id <track> [--name <text>] [--gain-db <n>] [--mute | --unmute]
  orvlet sound place <dir> --asset <id> --track <track> --at <s> [--duration <s>] [--offset <s>] [--loop]
                           [--fade-in <s>] [--fade-out <s>] [--gain-db <n> | --target-lufs <n>] [--id <clip>]
  orvlet sound unplace <dir> --clip <id>
  orvlet sound timeline <dir> [--json]
  orvlet sound export <dir> --out <file.wav> [--allow-clip]
  orvlet sound verify <dir> [--export <file.wav>] [--json]
  orvlet sound jobs <dir> [--json]
Options: --cwd <dir>

Effect kinds: impact, whoosh, click, riser, swell. Ambience loops (use --loop): wind, rain, hum, room-tone.
The default local route is deterministic signal processing, not a learned model. The learned local route
mlx.moss-soundeffect/1 needs a Python with mlx-audio (ORVLET_SOUND_PYTHON) and local weights; nothing is downloaded. Nothing is uploaded unless you
pass --endpoint and --accept-upload.
Exit codes: 0 ok, 1 refused or failed, 2 usage, 130 canceled.
`;

const EXIT_CANCELED = 130;
const OPTIONS = {
  "accept-immutable-models": { type: "boolean" }, "idle-s": { type: "string" },
  cwd: { type: "string" }, name: { type: "string" }, rate: { type: "string" }, route: { type: "string" }, kind: { type: "string" },
  duration: { type: "string" }, seed: { type: "string" }, loop: { type: "boolean" }, id: { type: "string" }, prompt: { type: "string" },
  endpoint: { type: "string" }, "accept-upload": { type: "boolean" }, "max-cost-usd": { type: "string" }, "api-key-env": { type: "string" },
  "timeout-s": { type: "string" }, asset: { type: "string" }, track: { type: "string" }, at: { type: "string" }, offset: { type: "string" },
  "fade-in": { type: "string" }, "fade-out": { type: "string" }, "gain-db": { type: "string" }, "target-lufs": { type: "string" }, mute: { type: "boolean" }, unmute: { type: "boolean" },
  clip: { type: "string" }, out: { type: "string" }, export: { type: "string" }, "allow-clip": { type: "boolean" }, json: { type: "boolean" },
  python: { type: "string" }, "model-dir": { type: "string" }, "codec-dir": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function requireId(value: string | undefined, label: string): string {
  if (!value) throw new SoundUsageError(`${label} is required.`);
  if (!SOUND_ID_PATTERN.test(value)) throw new SoundUsageError(`${label} must match ${SOUND_ID_PATTERN.source}.`);
  return value;
}

function envelope(samples: Float32Array, columns: number): string {
  const ramp = " .:-=+*#%@";
  const size = Math.max(1, Math.ceil(samples.length / columns));
  let line = "";
  for (let start = 0; start < samples.length; start += size) {
    let peak = 0;
    for (let index = start; index < Math.min(samples.length, start + size); index += 1) peak = Math.max(peak, Math.abs(samples[index] ?? 0));
    line += ramp[Math.min(ramp.length - 1, Math.round(peak * (ramp.length - 1)))];
  }
  return line;
}

async function preview(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const { project } = await loadProject(dir);
  const asset = project.assets.find((candidate) => candidate.id === values.asset);
  if (!asset) throw new SoundRefusal(`No asset "${values.asset ?? ""}". Assets: ${project.assets.map((candidate) => candidate.id).join(", ") || "none"}.`);
  const samples = await readAsset(dir, project, asset);
  const levels = measureLevels(samples);
  const loudness = measureLoudness(samples, project.sampleRate);
  const report = { id: asset.id, file: asset.file, sha256: asset.sha256, durationSeconds: asset.durationSeconds, ...levels, ...loudness, loopable: asset.loopable, loop: asset.loop ?? null, source: asset.source, provenance: asset.provenance };
  if (values.json) context.stdout.write(`${JSON.stringify(report)}\n`);
  else {
    context.stdout.write(
      [
        `${asset.id}  ${asset.durationSeconds.toFixed(3)} s  peak ${levels.peakDbfs} dBFS  RMS ${levels.rmsDbfs} dBFS  ${loudness.integratedLufs === null ? "loudness silent" : `${loudness.integratedLufs} LUFS (max momentary ${loudness.maxMomentaryLufs})`}  (measured from the stored file, hash verified)`,
        `route ${asset.source.route}  kind ${asset.source.kind}${asset.source.seed === undefined ? "" : `  seed ${asset.source.seed}`}`,
        asset.loopable ? `loop: seamless, seam ratio ${asset.loop?.seamDeltaRatio} (limit 3)` : "loop: no",
        `|${envelope(samples, 48)}|`,
        `sha256 ${asset.sha256}`,
        "",
      ].join("\n"),
    );
  }
  return 0;
}

async function track(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const { project } = await loadProject(dir);
  const id = requireId(values.id, "--id");
  const existing = project.tracks.find((candidate) => candidate.id === id);
  const gainDb = values["gain-db"] === undefined ? (existing?.gainDb ?? 0) : numberOption(values["gain-db"], "--gain-db");
  const next = { id, name: values.name ?? existing?.name ?? id, gainDb, muted: values.mute === true ? true : values.unmute === true ? false : (existing?.muted ?? false) };
  const tracks = existing ? project.tracks.map((candidate) => (candidate.id === id ? next : candidate)) : [...project.tracks, next];
  await saveProject(dir, { ...project, tracks });
  context.stdout.write(`Track ${id}: gain ${gainDb} dB${next.muted ? ", muted" : ""}.\n`);
  return 0;
}

async function place(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const { project } = await loadProject(dir);
  const asset = project.assets.find((candidate) => candidate.id === values.asset);
  if (!asset) throw new SoundRefusal(`No asset "${values.asset ?? ""}". Generated assets: ${project.assets.map((candidate) => candidate.id).join(", ") || "none"}. A failed or canceled job leaves no asset.`);
  const trackId = requireId(values.track, "--track");
  const loop = values.loop === true;
  const offset = numberOption(values.offset, "--offset", 0);
  const duration = values.duration === undefined ? (loop ? Number.NaN : asset.durationSeconds - offset) : numberOption(values.duration, "--duration");
  if (!Number.isFinite(duration)) throw new SoundUsageError("A looping clip needs --duration.");
  let gainDb = numberOption(values["gain-db"], "--gain-db", 0);
  if (values["target-lufs"] !== undefined) {
    if (values["gain-db"] !== undefined) throw new SoundRefusal("--target-lufs and --gain-db cannot be combined.");
    const target = numberOption(values["target-lufs"], "--target-lufs");
    if (target < -70 || target > 0) throw new SoundRefusal("--target-lufs must be between -70 and 0.");
    if (asset.integratedLufs === null || asset.integratedLufs === undefined) throw new SoundRefusal(`Asset ${asset.id} has no recorded loudness (silent or measured before loudness was recorded); use --gain-db.`);
    gainDb = Math.round((target - asset.integratedLufs) * 10) / 10;
    if (gainDb < -60 || gainDb > 24) throw new SoundRefusal(`Matching ${asset.integratedLufs} LUFS to ${target} LUFS needs ${gainDb} dB, outside -60..24 dB.`);
    if (asset.peakDbfs + gainDb > -1) throw new SoundRefusal(`Matching to ${target} LUFS needs ${gainDb} dB, which would put the peak at ${Math.round((asset.peakDbfs + gainDb) * 10) / 10} dBFS (limit -1 dBFS); choose a lower target.`);
  }
  const clip: SoundClip = {
    id: values.id === undefined ? nextId(project.clips.map((candidate) => candidate.id), asset.id) : requireId(values.id, "--id"),
    assetId: asset.id,
    trackId,
    startSeconds: numberOption(values.at, "--at"),
    durationSeconds: Math.round(duration * 1e6) / 1e6,
    assetOffsetSeconds: offset,
    loop,
    fadeInSeconds: numberOption(values["fade-in"], "--fade-in", 0),
    fadeOutSeconds: numberOption(values["fade-out"], "--fade-out", 0),
    gainDb,
  };
  const tracks = project.tracks.some((candidate) => candidate.id === trackId) ? project.tracks : [...project.tracks, { id: trackId, name: trackId, gainDb: 0, muted: false }];
  const next: SoundProject = { ...project, tracks, clips: [...project.clips, clip] };
  const problems = validateSoundProject(next);
  if (problems.length > 0) throw new SoundRefusal(problems.join("\n"));
  if (!(clip.startSeconds >= 0)) throw new SoundRefusal("--at must be 0 or later; a clip cannot start before the timeline.");
  await saveProject(dir, next);
  context.stdout.write(`Placed ${clip.id}: ${asset.id} on ${trackId} at ${clip.startSeconds} s for ${clip.durationSeconds} s${loop ? " (looped)" : ""}, fades ${clip.fadeInSeconds}/${clip.fadeOutSeconds} s, gain ${clip.gainDb} dB.\n`);
  return 0;
}

async function unplace(context: SoundCommandContext, dir: string, values: SoundOptions): Promise<number> {
  const { project } = await loadProject(dir);
  if (!project.clips.some((clip) => clip.id === values.clip)) throw new SoundRefusal(`No clip "${values.clip ?? ""}".`);
  await saveProject(dir, { ...project, clips: project.clips.filter((clip) => clip.id !== values.clip) });
  context.stdout.write(`Removed clip ${values.clip}. The asset and its file are kept.\n`);
  return 0;
}

async function loadSamples(dir: string, project: SoundProject): Promise<Map<string, Float32Array>> {
  const samples = new Map<string, Float32Array>();
  for (const asset of project.assets) samples.set(asset.id, await readAsset(dir, project, asset));
  return samples;
}

async function writeAtomic(path: string, bytes: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, bytes);
  await rename(temporary, path);
}

async function exportMix(context: SoundCommandContext, dir: string, values: SoundOptions, cwd: string): Promise<number> {
  if (!values.out) throw new SoundUsageError("--out <file.wav> is required.");
  const { project, sha256: projectSha256 } = await loadProject(dir);
  if (project.clips.length === 0) throw new SoundRefusal("The timeline has no clips to export.");
  const out = resolve(cwd, values.out);
  if (!out.toLowerCase().endsWith(".wav")) throw new SoundUsageError("--out must end in .wav.");
  const render = renderMix(project, await loadSamples(dir, project));
  const exported = finalizeMix(render);
  if (exported.clipped > 0 && values["allow-clip"] !== true) {
    throw new SoundRefusal(`The mix exceeds full scale on ${exported.clipped} samples (predicted peak ${exported.predicted.peakDbfs} dBFS). Lower a gain or pass --allow-clip.`);
  }
  const wav = encodeWavMono16(exported.pcm, project.sampleRate);
  const decoded = decodeWavMono16(wav);
  const measured = measureLevels(decoded.samples);
  if (!levelsAgree(exported.predicted, measured)) {
    throw new SoundRefusal(`Predicted levels (${exported.predicted.peakDbfs}/${exported.predicted.rmsDbfs} dBFS) do not match the written file (${measured.peakDbfs}/${measured.rmsDbfs}); nothing was exported.`);
  }
  const measuredLoudness = measureLoudness(decoded.samples, project.sampleRate);
  if (!loudnessAgree(exported.predictedLoudness, measuredLoudness)) {
    throw new SoundRefusal(`Predicted loudness (${exported.predictedLoudness.integratedLufs} LUFS) does not match the written file (${measuredLoudness.integratedLufs} LUFS); nothing was exported.`);
  }
  const spans = new Map(render.clips.map((entry) => [entry.clip.id, measureLevels(decoded.samples, entry.startSample, entry.startSample + entry.sampleCount)]));
  const manifest = buildSoundManifest({
    project, projectSha256, render, clipped: exported.clipped, predicted: exported.predicted, measured, predictedLoudness: exported.predictedLoudness, measuredLoudness, measuredSpans: spans,
    wavFile: out.split("/").at(-1) ?? out, wavSha256: sha256Hex(wav), wavBytes: wav.byteLength, exportedAt: (context.now ?? (() => new Date()))().toISOString(),
  });
  const svg = renderTimelineSvg(project, new Map(project.assets.map((asset) => [asset.id, asset.durationSeconds])));
  const base = out.slice(0, -4);
  await writeAtomic(out, wav);
  await writeAtomic(`${base}.timing.json`, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeAtomic(`${base}.timeline.svg`, svg);
  context.stdout.write(
    `Exported ${out}\n  ${manifest.wav.durationSeconds} s, ${project.sampleRate} Hz mono 16-bit, sha256 ${manifest.wav.sha256}\n  levels: predicted peak ${exported.predicted.peakDbfs} / RMS ${exported.predicted.rmsDbfs} dBFS; measured from the file peak ${measured.peakDbfs} / RMS ${measured.rmsDbfs} dBFS; clipped samples ${exported.clipped}\n  loudness: predicted ${exported.predictedLoudness.integratedLufs ?? "silent"} LUFS, measured from the file ${measuredLoudness.integratedLufs ?? "silent"} LUFS (BS.1770-4 integrated; true peak not measured)\n  ${base}.timing.json\n  ${base}.timeline.svg\n`,
  );
  return 0;
}

async function verify(context: SoundCommandContext, dir: string, values: SoundOptions, cwd: string): Promise<number> {
  const { project, sha256 } = await loadProject(dir);
  const samples = await loadSamples(dir, project);
  const lines = [`Project "${project.name}": schema and timeline rules valid; ${project.assets.length} assets re-hashed and decoded; ${project.clips.length} clips; ${project.jobs.length} jobs (project sha256 ${sha256}).`];
  let exportMatches: boolean | null = null;
  if (values.export) {
    const wavPath = resolve(cwd, values.export);
    const manifest = JSON.parse(await readFile(`${wavPath.slice(0, -4)}.timing.json`, "utf8")) as { wav?: { sha256?: string }; projectSha256?: string };
    const fileBytes = await readFile(wavPath);
    const fileHash = sha256Hex(fileBytes);
    const render = finalizeMix(renderMix(project, samples));
    const rendered = sha256Hex(encodeWavMono16(render.pcm, project.sampleRate));
    exportMatches = fileHash === manifest.wav?.sha256 && rendered === fileHash;
    lines.push(`Export ${wavPath}: file ${fileHash === manifest.wav?.sha256 ? "matches" : "DOES NOT match"} its manifest; re-render ${rendered === fileHash ? "reproduces" : "DOES NOT reproduce"} it; project ${manifest.projectSha256 === sha256 ? "unchanged since export" : "changed since export"}.`);
  }
  context.stdout.write(values.json ? `${JSON.stringify({ valid: true, projectSha256: sha256, exportMatches })}\n` : `${lines.join("\n")}\n`);
  return exportMatches === false ? 1 : 0;
}

export async function runSoundCommand(context: SoundCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    // `--gain-db -6` is a value, not an option: join negative numbers to their flag.
    const args: string[] = [];
    context.argv.forEach((arg, index) => {
      const previous = context.argv[index - 1];
      if (index > 0 && previous?.startsWith("--") && !previous.includes("=") && /^-\d/u.test(arg) && OPTIONS[previous.slice(2) as keyof typeof OPTIONS]?.type === "string") args[args.length - 1] = `${previous}=${arg}`;
      else args.push(arg);
    });
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return SOUND_EXIT_USAGE;
  }
  const values: SoundOptions = parsed.values;
  const [action, target, extra] = parsed.positionals;
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : SOUND_EXIT_USAGE;
  }
  const cwd = resolve(context.cwd, values.cwd ?? ".");
  try {
    if (action === "routes") {
      const routes = listSoundRoutes();
      context.stdout.write(values.json ? `${JSON.stringify(routes)}\n` : `${routes.map((route) => `${route.id}  [${route.kind}, ${route.status}]\n  ${route.summary}\n  limits: ${route.limits}`).join("\n")}\n`);
      return 0;
    }
    if (!target || extra) throw new SoundUsageError("Name one project directory.");
    const dir = resolve(cwd, target);
    switch (action) {
      case "new": {
        const rate = numberOption(values.rate, "--rate", SOUND_DEFAULT_SAMPLE_RATE);
        if (!(SOUND_SAMPLE_RATES as readonly number[]).includes(rate)) throw new SoundUsageError(`--rate must be ${SOUND_SAMPLE_RATES.join(" or ")}.`);
        if (!values.name?.trim()) throw new SoundUsageError("--name is required.");
        const project: SoundProject = { object: "orvlet.sound-project", version: 1, name: values.name.trim(), sampleRate: rate as 44_100 | 48_000, createdAt: (context.now ?? (() => new Date()))().toISOString(), assets: [], tracks: [], clips: [], jobs: [] };
        await createProject(dir, project);
        context.stdout.write(`Created ${projectPaths(dir).file} (${rate} Hz mono).\n`);
        return 0;
      }
      case "session": return await runSoundSession(context, dir, values);
      case "generate": return await runGenerate(context, dir, values);
      case "preview": return await preview(context, dir, values);
      case "track": return await track(context, dir, values);
      case "place": return await place(context, dir, values);
      case "unplace": return await unplace(context, dir, values);
      case "timeline": {
        const { project } = await loadProject(dir);
        context.stdout.write(values.json ? `${JSON.stringify({ project })}\n` : renderTimelineText(project));
        return 0;
      }
      case "export": return await exportMix(context, dir, values, cwd);
      case "verify": return await verify(context, dir, values, cwd);
      case "jobs": {
        const { project } = await loadProject(dir);
        const rows = project.jobs.map((job) => `${job.id}  ${job.state.padEnd(9)} ${job.route}  ${job.assetId ?? "-"}${job.billing ? `  est ${job.billing.estimatedCostUsd} USD charged ${job.billing.chargedCostUsd ?? "unknown"} (${job.billing.scope})` : ""}${job.error ? `  ${job.error}` : ""}`);
        context.stdout.write(values.json ? `${JSON.stringify(project.jobs)}\n` : `${rows.join("\n") || "No jobs."}\n`);
        return 0;
      }
      default:
        throw new SoundUsageError(`Unknown sound command: ${action}.`);
    }
  } catch (error) {
    if (error instanceof SoundUsageError) {
      context.stderr.write(`${error.message}\n\n${USAGE}`);
      return SOUND_EXIT_USAGE;
    }
    if (error instanceof SoundExternalError && error.kind === "canceled") {
      context.stderr.write(`orvlet sound: ${error.message} The job is recorded as canceled; no clip was added.\n`);
      return EXIT_CANCELED;
    }
    if (error instanceof SoundRefusal || error instanceof SoundStoreError || error instanceof SoundExternalError || error instanceof SoundMixError || error instanceof SoundWavError || error instanceof SoundRouteError) {
      context.stderr.write(`orvlet sound: ${error.message}\n`);
      return 1;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES" || code === "EEXIST") {
      context.stderr.write(`orvlet sound: ${(error as Error).message}\n`);
      return 1;
    }
    throw error;
  }
}
