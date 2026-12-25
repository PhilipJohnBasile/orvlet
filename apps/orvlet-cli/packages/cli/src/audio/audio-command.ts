// `orvlet audio` (specs/audio-editing-and-separation.md): non-destructive audio editing, local
// source separation and speech restoration on this Mac. Usage errors exit 2, failures exit 1.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  compareAlignment,
  editOperationSchema,
  encodeWav,
  frameCount,
  levelReport,
  parseWav,
  renderEditList,
  timelineFramesAfter,
  type EditOperation,
  type PcmAudio,
  type WavBitDepth,
} from "@orvlet/shared/audio-edit";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { runModelJob } from "./model-jobs.js";
import { AUDIO_ROUTES } from "./routes.js";
import {
  AUDIO_PROJECT_FORMAT,
  AudioCommandError,
  activeOperations,
  appendHistory,
  findSource,
  loadProject,
  nowIso,
  readHistory,
  readSourceVerified,
  saveProject,
  sha256Bytes,
  writeFileAtomic,
  type AudioProject,
  type AudioSource,
} from "./store.js";

const USAGE = `Usage: orvlet audio <subcommand> <project-dir> [options]

  init <dir> --name <text>                      create a project
  import <dir> <file.wav> --license-name <text> [--license-note <text>] [--label <text>]
  list <dir> [--json]                           sources, edit lists and jobs
  edit <dir> <cut|silence|fade-in|fade-out|gain> --source <id> [--start s] [--end s]
       [--duration s] [--db n] [--curve linear|cosine] [--declick-ms n]
  undo <dir> --source <id>                      undo the last active edit
  redo <dir> --source <id>                      redo the last undone edit
  history <dir> [--json]                        timed edit and job history
  render <dir> --source <id> --out <name.wav> [--bit-depth 16|24|32f]
       [--clip-policy error|clamp|normalize]    export the edited timeline
  separate <dir> --source <id> --route <route> (--stem <name> | --query <text>)
       --model-dir <dir> [--python <exe>]       target + exact residual
       routes: mlx-mel-roformer --stem vocals; torch-htdemucs --stem drums|bass|other|vocals;
       mlx-sam-audio --query "a dog barking" (text-guided)
  denoise <dir> --source <id> --route mlx-deepfilternet --model-dir <dir> [--python <exe>]
  compare <dir> --reference <id> --candidate <id> [--json]
  verify-sum <dir> --target <id> --residual <id> --source <id> [--json]
  routes [--json]                               list the shipped routes

Everything stays on this Mac. Separation needs a local Python (ORVLET_AUDIO_PYTHON) with mlx-audio,
or torch and demucs for torch-htdemucs, and a local model directory; nothing is downloaded. See specs/audio-editing-and-separation.md.`;

const OPTIONS = {
  name: { type: "string" },
  "license-name": { type: "string" },
  "license-note": { type: "string" },
  label: { type: "string" },
  source: { type: "string" },
  start: { type: "string" },
  end: { type: "string" },
  duration: { type: "string" },
  db: { type: "string" },
  curve: { type: "string" },
  "declick-ms": { type: "string" },
  out: { type: "string" },
  "bit-depth": { type: "string" },
  "clip-policy": { type: "string" },
  route: { type: "string" },
  stem: { type: "string" },
  query: { type: "string" },
  "model-dir": { type: "string" },
  python: { type: "string" },
  reference: { type: "string" },
  candidate: { type: "string" },
  target: { type: "string" },
  residual: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Parsed = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;

function required(values: Parsed["values"], key: keyof typeof OPTIONS): string {
  const value = values[key];
  if (typeof value !== "string" || value.length === 0) throw new AudioCommandError(`--${key} is required.`, 2);
  return value;
}

function numberOption(values: Parsed["values"], key: keyof typeof OPTIONS): number {
  const raw = required(values, key);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new AudioCommandError(`--${key} must be a number, got "${raw}".`, 2);
  return parsed;
}

function print(ctx: RunContext, text: string): void {
  ctx.stdout.write(`${text}\n`);
}

function describeSource(source: AudioSource): string {
  return `${source.id}  ${source.label}  ${source.durationSeconds.toFixed(3)} s  ${source.sampleRate} Hz x${source.channels}  ${source.origin.kind}${source.origin.parent ? ` of ${source.origin.parent}` : ""}`;
}

async function loadAudio(dir: string, source: AudioSource): Promise<PcmAudio> {
  return parseWav(await readSourceVerified(dir, source));
}

async function cmdInit(ctx: RunContext, dir: string, values: Parsed["values"]): Promise<number> {
  const name = required(values, "name");
  await mkdir(join(dir, "sources"), { recursive: true });
  await mkdir(join(dir, "renders"), { recursive: true });
  await mkdir(join(dir, "jobs"), { recursive: true });
  try {
    await loadProject(dir);
    throw new AudioCommandError(`${dir} already holds an audio project.`);
  } catch (error) {
    if (!(error instanceof AudioCommandError) || error.message.includes("already holds")) throw error;
  }
  const project: AudioProject = {
    format: AUDIO_PROJECT_FORMAT,
    version: 1,
    name,
    createdAt: nowIso(),
    counters: { source: 0, edit: 0, job: 0 },
    sources: [],
    edits: {},
    jobs: [],
  };
  await saveProject(dir, project);
  print(ctx, `Created audio project "${name}" at ${dir}.`);
  return 0;
}

async function cmdImport(ctx: RunContext, dir: string, file: string | undefined, values: Parsed["values"]): Promise<number> {
  if (!file) throw new AudioCommandError("import needs a WAV file path.", 2);
  const licenseName = required(values, "license-name");
  const bytes = new Uint8Array(await readFile(file).catch(() => { throw new AudioCommandError(`Cannot read ${file}.`); }));
  const audio = (() => {
    try {
      return parseWav(bytes);
    } catch (error) {
      throw new AudioCommandError(error instanceof Error ? error.message : String(error));
    }
  })();
  const project = await loadProject(dir);
  project.counters.source += 1;
  const id = `s${project.counters.source}`;
  const target = `sources/${id}.wav`;
  await copyFile(file, join(dir, target));
  const source: AudioSource = {
    id,
    label: values.label ?? basename(file),
    file: target,
    sha256: sha256Bytes(bytes),
    sampleRate: audio.sampleRate,
    channels: audio.channels.length,
    frames: frameCount(audio),
    durationSeconds: frameCount(audio) / audio.sampleRate,
    license: { name: licenseName, ...(values["license-note"] ? { note: values["license-note"] } : {}) },
    origin: { kind: "import" },
    addedAt: nowIso(),
  };
  project.sources.push(source);
  await saveProject(dir, project);
  await appendHistory(dir, { action: "import", source: id, detail: { file: basename(file), sha256: source.sha256, license: licenseName } });
  print(ctx, `Imported ${describeSource(source)}\n  sha256 ${source.sha256}`);
  return 0;
}

function operationFrom(kind: string, values: Parsed["values"]): EditOperation {
  const shape: Record<string, unknown> = { kind };
  const pick = (key: keyof typeof OPTIONS, target: string): void => {
    if (values[key] !== undefined) shape[target] = numberOption(values, key);
  };
  pick("start", "start");
  pick("end", "end");
  pick("duration", "duration");
  pick("db", "db");
  pick("declick-ms", "declickMs");
  if (values.curve !== undefined) shape.curve = values.curve;
  const parsed = editOperationSchema.safeParse(shape);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AudioCommandError(`Invalid ${kind} operation: ${issue?.path.join(".") || "kind"} ${issue?.message ?? "is invalid"}.`, 2);
  }
  return parsed.data;
}

async function cmdEdit(ctx: RunContext, dir: string, kind: string | undefined, values: Parsed["values"]): Promise<number> {
  if (!kind) throw new AudioCommandError("edit needs an operation: cut, silence, fade-in, fade-out or gain.", 2);
  const operation = operationFrom(kind, values);
  const project = await loadProject(dir);
  const source = findSource(project, required(values, "source"));
  let frames: number;
  try {
    frames = timelineFramesAfter(source.frames, source.sampleRate, [...activeOperations(project, source.id), operation]);
  } catch (error) {
    throw new AudioCommandError(error instanceof Error ? error.message : String(error));
  }
  project.counters.edit += 1;
  const id = `e${project.counters.edit}`;
  const list = (project.edits[source.id] ?? []).filter((entry) => entry.state === "active");
  list.push({ id, state: "active", addedAt: nowIso(), operation });
  project.edits[source.id] = list; // adding an operation discards the redo stack
  await saveProject(dir, project);
  await appendHistory(dir, { action: "edit-add", source: source.id, operation: id, detail: { operation } });
  print(ctx, `Added ${id} ${JSON.stringify(operation)} to ${source.id}; timeline is now ${(frames / source.sampleRate).toFixed(3)} s.`);
  return 0;
}

async function cmdUndoRedo(ctx: RunContext, dir: string, direction: "undo" | "redo", values: Parsed["values"]): Promise<number> {
  const project = await loadProject(dir);
  const source = findSource(project, required(values, "source"));
  const list = project.edits[source.id] ?? [];
  let index = -1;
  if (direction === "undo") {
    for (let i = list.length - 1; i >= 0; i -= 1) if (list[i]?.state === "active") { index = i; break; }
  } else {
    index = list.findIndex((entry) => entry.state === "undone");
  }
  const entry = list[index];
  if (!entry) throw new AudioCommandError(`Nothing to ${direction} on ${source.id}.`);
  entry.state = direction === "undo" ? "undone" : "active";
  await saveProject(dir, project);
  await appendHistory(dir, { action: direction === "undo" ? "edit-undo" : "edit-redo", source: source.id, operation: entry.id });
  print(ctx, `${direction === "undo" ? "Undid" : "Redid"} ${entry.id} (${entry.operation.kind}) on ${source.id}.`);
  return 0;
}

async function cmdRender(ctx: RunContext, dir: string, values: Parsed["values"]): Promise<number> {
  const project = await loadProject(dir);
  const source = findSource(project, required(values, "source"));
  const out = required(values, "out");
  if (basename(out) !== out || !out.endsWith(".wav")) throw new AudioCommandError("--out must be a plain file name ending in .wav (written to renders/).", 2);
  const depthText = values["bit-depth"] ?? "16";
  if (!["16", "24", "32f"].includes(depthText)) throw new AudioCommandError("--bit-depth must be 16, 24 or 32f.", 2);
  const depth: WavBitDepth = depthText === "32f" ? "32f" : (Number(depthText) as 16 | 24);
  const policy = values["clip-policy"] ?? "error";
  if (!["error", "clamp", "normalize"].includes(policy)) throw new AudioCommandError("--clip-policy must be error, clamp or normalize.", 2);
  const operations = activeOperations(project, source.id);
  let rendered: PcmAudio;
  try {
    rendered = renderEditList(await loadAudio(dir, source), operations);
  } catch (error) {
    throw new AudioCommandError(error instanceof Error ? error.message : String(error));
  }
  const levels = levelReport(rendered);
  let note = "";
  if (depth !== "32f" && levels.peak > 1) {
    if (policy === "error") {
      throw new AudioCommandError(`Render would clip: peak ${levels.peak.toFixed(3)} (${levels.clippedSamples} samples over full scale). Nothing written; use --clip-policy clamp or normalize, or --bit-depth 32f.`);
    }
    if (policy === "normalize") {
      const factor = 10 ** (-1 / 20) / levels.peak;
      for (const channel of rendered.channels) for (let i = 0; i < channel.length; i += 1) channel[i] = (channel[i] as number) * factor;
      note = ` normalized by ${factor.toFixed(4)} to -1 dBFS`;
    } else note = ` clamped ${levels.clippedSamples} samples`;
  }
  const bytes = encodeWav(rendered, depth);
  await mkdir(join(dir, "renders"), { recursive: true });
  await writeFileAtomic(join(dir, "renders", out), bytes);
  await appendHistory(dir, { action: "render", source: source.id, detail: { out, bitDepth: depthText, operations: operations.length, sha256: sha256Bytes(bytes), peak: levels.peak, clippedSamples: levels.clippedSamples, policy } });
  print(ctx, `Rendered ${source.id} with ${operations.length} edit(s) to renders/${out}: ${(frameCount(rendered) / rendered.sampleRate).toFixed(3)} s, peak ${levels.peak.toFixed(3)}, ${levels.clippedSamples} sample(s) over full scale${note}.`);
  return 0;
}

async function cmdModel(ctx: RunContext, dir: string, kind: "separate" | "restore", values: Parsed["values"]): Promise<number> {
  const abort = new AbortController();
  const onSignal = (): void => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const result = await runModelJob({
      dir,
      sourceId: required(values, "source"),
      kind,
      routeId: required(values, "route"),
      ...(values.stem !== undefined ? { stem: values.stem } : {}),
      ...(values.query !== undefined ? { query: values.query } : {}),
      python: values.python,
      modelDir: values["model-dir"] ? resolve(values["model-dir"]) : undefined,
      signal: abort.signal,
      log: (line) => print(ctx, line),
    });
    const outputs = result.outputs.map(describeSource).join("\n  ");
    print(ctx, `Job ${result.jobId} completed.\n  ${outputs}`);
    if (values.json) print(ctx, JSON.stringify(result.report));
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function cmdCompare(ctx: RunContext, dir: string, values: Parsed["values"]): Promise<number> {
  const project = await loadProject(dir);
  const reference = findSource(project, required(values, "reference"));
  const candidate = findSource(project, required(values, "candidate"));
  if (reference.sampleRate !== candidate.sampleRate) throw new AudioCommandError("compare needs equal sample rates; resample first.");
  const report = compareAlignment(await loadAudio(dir, reference), await loadAudio(dir, candidate));
  print(ctx, values.json ? JSON.stringify(report) : `frames ${report.referenceFrames} vs ${report.candidateFrames} (delta ${report.frameDelta}), lag ${report.lagFrames}, max error ${report.maxAbsError}, SNR ${report.snrDb ?? "n/a"} dB`);
  return 0;
}

async function cmdVerifySum(ctx: RunContext, dir: string, values: Parsed["values"]): Promise<number> {
  const project = await loadProject(dir);
  const [source, target, residual] = [required(values, "source"), required(values, "target"), required(values, "residual")].map((id) => findSource(project, id)) as [AudioSource, AudioSource, AudioSource];
  const [a, t, r] = await Promise.all([loadAudio(dir, source), loadAudio(dir, target), loadAudio(dir, residual)]);
  const sum: PcmAudio = { sampleRate: t.sampleRate, channels: t.channels.map((c, k) => c.map((v, i) => v + ((r.channels[k] as Float32Array)[i] as number))) };
  const report = compareAlignment(a, sum);
  print(ctx, values.json ? JSON.stringify(report) : `target + residual vs source: frame delta ${report.frameDelta}, max error ${report.maxAbsError}`);
  return report.frameDelta === 0 && (report.maxAbsError ?? 0) < 1e-4 ? 0 : 1;
}

async function cmdList(ctx: RunContext, dir: string, values: Parsed["values"]): Promise<number> {
  const project = await loadProject(dir);
  if (values.json) {
    print(ctx, JSON.stringify(project));
    return 0;
  }
  print(ctx, `Project "${project.name}"`);
  for (const source of project.sources) {
    print(ctx, `  ${describeSource(source)}`);
    for (const entry of project.edits[source.id] ?? []) print(ctx, `      ${entry.id} [${entry.state}] ${JSON.stringify(entry.operation)}`);
  }
  for (const job of project.jobs) print(ctx, `  job ${job.id} ${job.kind} ${job.state} ${job.route} on ${job.source} -> ${job.outputs.join(", ") || "(none)"}`);
  return 0;
}

export async function runAudioCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  try {
    const parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
    const [subcommand, dirArg, extra] = parsed.positionals;
    const { values } = parsed;
    if (values.help || subcommand === undefined || subcommand === "help") {
      print(ctx, USAGE);
      return 0;
    }
    if (subcommand === "routes") {
      if (values.json) print(ctx, JSON.stringify(AUDIO_ROUTES.map(({ id, task, stems, textGuided, modelLabel, limits, synthetic, modelFiles, needs }) => ({ id, task, stems, textGuided, modelLabel, limits, synthetic, modelFiles, needs }))));
      else for (const route of AUDIO_ROUTES) print(ctx, `${route.id}\t${route.task}\tstems: ${route.stems.join(",") || "-"}\t${route.modelLabel}\ttext-guided: ${route.textGuided ? "yes" : "no"}`);
      return 0;
    }
    if (!dirArg) throw new AudioCommandError(`${subcommand} needs a project directory.`, 2);
    const dir = resolve((deps.cwd ?? process.cwd)(), dirArg);
    switch (subcommand) {
      case "init": return await cmdInit(ctx, dir, values);
      case "import": return await cmdImport(ctx, dir, extra ? resolve((deps.cwd ?? process.cwd)(), extra) : undefined, values);
      case "list": return await cmdList(ctx, dir, values);
      case "edit": return await cmdEdit(ctx, dir, extra, values);
      case "undo": return await cmdUndoRedo(ctx, dir, "undo", values);
      case "redo": return await cmdUndoRedo(ctx, dir, "redo", values);
      case "history": {
        const history = await readHistory(dir);
        for (const entry of history) print(ctx, values.json ? JSON.stringify(entry) : `${String(entry.seq).padStart(3)} ${entry.at} ${entry.action}${entry.source ? ` ${entry.source}` : ""}${entry.operation ? ` ${entry.operation}` : ""}`);
        return 0;
      }
      case "render": return await cmdRender(ctx, dir, values);
      case "separate": return await cmdModel(ctx, dir, "separate", values);
      case "denoise": return await cmdModel(ctx, dir, "restore", values);
      case "compare": return await cmdCompare(ctx, dir, values);
      case "verify-sum": return await cmdVerifySum(ctx, dir, values);
      default:
        throw new AudioCommandError(`Unknown audio subcommand: ${subcommand}`, 2);
    }
  } catch (error) {
    if (error instanceof AudioCommandError) {
      ctx.stderr.write(`${error.message}\n${error.exitCode === 2 ? `\n${USAGE}\n` : ""}`);
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n\n${USAGE}\n`);
    return 2;
  }
}
