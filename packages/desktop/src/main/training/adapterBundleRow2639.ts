/**
 * Main's portable adapter bundle export (specs/adapter-export-bundle-row-2639.md, row 2639). Stages
 * one finished adapter with its model card and run settings in a private folder, has the worker load
 * it on the CPU and answer a fixed prompt, and only then publishes the folder with a manifest of
 * every file's SHA-256. A failed check leaves nothing behind. The training dataset is copied only
 * when the caller asks for it.
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ADAPTER_BUNDLE_FORMAT,
  ADAPTER_BUNDLE_SUFFIX,
  ADAPTER_BUNDLE_VERSION,
  adapterBundleManifestSchema,
  adapterBundleRunSettings,
  adapterBundleVerificationSchema,
  buildAdapterModelCard,
  type AdapterBundleManifest,
  type AdapterBundleResult,
  type AdapterBundleVerification,
  type TrainingAdapterView,
  adapterSourceLabel,
} from "@orvlet/shared/train-and-export";
import { sha256File } from "./trainingData.js";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

/** Loading a base model on the CPU and generating a few tokens; a stuck worker is stopped. */
export const ADAPTER_BUNDLE_VERIFY_TIMEOUT_MS = 30 * 60_000;
/** The only adapter files that go into a bundle (checkpoints and optimizer state stay behind). */
const ADAPTER_FILES = [
  { name: "adapters.safetensors", role: "adapter-weights", required: true },
  { name: "adapter_config.json", role: "adapter-config", required: true },
  { name: ".orvlet-adapter.json", role: "adapter-record", required: true },
] as const;
const DATASET_FILES = [
  { name: "train.jsonl", required: true },
  { name: "valid.jsonl", required: false },
] as const;

type FileEntry = AdapterBundleManifest["files"][number];

async function fileEntry(root: string, path: string, role: FileEntry["role"]): Promise<FileEntry> {
  const full = join(root, path);
  return { path, role, bytes: (await stat(full)).size, sha256: await sha256File(full) };
}

async function runVerification(input: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  startProcess: StartTrainingProcess;
  workDirectory: string;
  modelPath: string;
  adapterDirectory: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<AdapterBundleVerification> {
  await mkdir(input.workDirectory, { recursive: true, mode: 0o700 });
  const config = join(input.workDirectory, "verify-bundle.json");
  await writeFile(config, JSON.stringify({ modelPath: input.modelPath, adapterDirectory: input.adapterDirectory }), { mode: 0o600 });
  let result: unknown;
  const failures: string[] = [];
  const child = input.startProcess({
    command: input.python,
    args: ["-E", "-s", "-B", input.workerScript, "verify-bundle", config],
    cwd: input.workDirectory,
    env: trainingChildEnvironment(input.env),
    logFile: join(input.workDirectory, "worker.log"),
    onLine: (line) => {
      try {
        const event = JSON.parse(line) as { event?: string; message?: string; result?: unknown };
        if (event.event === "bundle-verification") result = event.result;
        if (event.event === "error" && event.message) failures.push(event.message);
      } catch {
        // Not a protocol line.
      }
    },
  });
  const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
  if (input.signal?.aborted) stop();
  input.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, input.timeoutMs ?? ADAPTER_BUNDLE_VERIFY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const exit = await child.exited;
    if (exit.spawnError) throw new Error(`The verification worker could not start: ${exit.spawnError}`);
    if (input.signal?.aborted) throw new Error("The export was cancelled.");
    if (exit.code !== 0) throw new Error(`The adapter did not pass the CPU check: ${failures[0] ?? `the worker exited with ${exit.code ?? exit.signal}`}`);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", stop);
  }
  const parsed = adapterBundleVerificationSchema.safeParse(result);
  if (!parsed.success) throw new Error("The verification worker returned no readable result.");
  return parsed.data;
}

export async function exportAdapterBundle(input: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  startProcess: StartTrainingProcess;
  /** A private scratch folder under Training for the worker's config and log; removed afterwards. */
  workDirectory: string;
  adapter: TrainingAdapterView;
  baseModel: { path: string; name: string; license: string | null };
  outputDirectory: string;
  includeDataset: boolean;
  /** The job's `data` folder holding the training split (used only when `includeDataset`). */
  datasetDirectory: string;
  now: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<AdapterBundleResult> {
  const { record } = input.adapter;
  if (!(await stat(input.outputDirectory).then((info) => info.isDirectory(), () => false))) {
    throw new Error("Choose an existing folder for the bundle.");
  }
  const finalPath = join(input.outputDirectory, `${record.id}${ADAPTER_BUNDLE_SUFFIX}`);
  if (await stat(finalPath).then(() => true, () => false)) throw new Error(`${finalPath} already exists; choose another folder or remove it.`);
  const staging = join(input.outputDirectory, `.${record.id}${ADAPTER_BUNDLE_SUFFIX}.partial-${randomUUID().slice(0, 8)}`);
  await mkdir(join(staging, "adapter"), { recursive: true, mode: 0o700 });
  try {
    const files: FileEntry[] = [];
    for (const item of ADAPTER_FILES) {
      const from = join(input.adapter.path, item.name);
      if (!(await stat(from).then((info) => info.isFile(), () => false))) throw new Error(`The adapter has no ${item.name}.`);
      await copyFile(from, join(staging, "adapter", item.name));
    }
    // The bytes bundled must be the bytes Main recorded when training finished.
    const weights = await sha256File(join(staging, "adapter", "adapters.safetensors"));
    if (weights !== record.adapterSHA256) throw new Error("The adapter's weights changed after training (SHA-256 differs from its record); it was not exported.");
    for (const item of ADAPTER_FILES) files.push(await fileEntry(staging, `adapter/${item.name}`, item.role));

    if (input.includeDataset) {
      await mkdir(join(staging, "dataset"), { mode: 0o700 });
      for (const item of DATASET_FILES) {
        const from = join(input.datasetDirectory, item.name);
        if (!(await stat(from).then((info) => info.isFile(), () => false))) {
          if (item.required) throw new Error("The training data of this adapter is no longer stored, so it cannot be included. Export without the dataset.");
          continue;
        }
        await copyFile(from, join(staging, "dataset", item.name));
        files.push(await fileEntry(staging, `dataset/${item.name}`, "dataset"));
      }
    }

    const verification = await runVerification({
      python: input.python,
      workerScript: input.workerScript,
      env: input.env,
      startProcess: input.startProcess,
      workDirectory: input.workDirectory,
      modelPath: input.baseModel.path,
      adapterDirectory: join(staging, "adapter"),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });

    await writeFile(join(staging, "verification.json"), `${JSON.stringify(verification, null, 2)}\n`, { mode: 0o600 });
    await writeFile(join(staging, "run-settings.json"), `${JSON.stringify(adapterBundleRunSettings(record), null, 2)}\n`, { mode: 0o600 });
    await writeFile(
      join(staging, "MODEL_CARD.md"),
      buildAdapterModelCard({ record, baseModelName: input.baseModel.name, baseModelLicense: input.baseModel.license, verification, datasetIncluded: input.includeDataset }),
      { mode: 0o600 },
    );
    files.push(
      await fileEntry(staging, "verification.json", "verification"),
      await fileEntry(staging, "run-settings.json", "run-settings"),
      await fileEntry(staging, "MODEL_CARD.md", "model-card"),
    );

    const manifest: AdapterBundleManifest = {
      format: ADAPTER_BUNDLE_FORMAT,
      version: ADAPTER_BUNDLE_VERSION,
      createdAt: input.now(),
      adapter: { id: record.id, name: record.name, baseModel: record.baseModel, adapterSHA256: record.adapterSHA256 },
      datasetIncluded: input.includeDataset,
      sourceLabel: adapterSourceLabel(record.trainingSources).label,
      verification,
      files,
    };
    adapterBundleManifestSchema.parse(manifest);
    await writeFile(join(staging, "bundle.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await rename(staging, finalPath);
    return {
      path: finalPath,
      files: files.length + 1,
      bytes: files.reduce((sum, item) => sum + item.bytes, 0),
      datasetIncluded: input.includeDataset,
      verification,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(input.workDirectory, { recursive: true, force: true });
  }
}

/**
 * Re-reads a bundle folder: the manifest must parse, every listed file must exist with the recorded
 * size and SHA-256, and no unlisted file may be present. Returns the manifest.
 */
export async function checkAdapterBundle(path: string): Promise<AdapterBundleManifest> {
  const manifest = adapterBundleManifestSchema.parse(JSON.parse(await readFile(join(path, "bundle.json"), "utf8")) as unknown);
  const listed = new Set(manifest.files.map((item) => item.path));
  for (const item of manifest.files) {
    const digest = createHash("sha256");
    digest.update(await readFile(join(path, item.path)));
    if (digest.digest("hex") !== item.sha256) throw new Error(`${item.path} does not match the bundle manifest.`);
  }
  const present: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(join(path, relative), { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(next);
      else present.push(next);
    }
  };
  await walk("");
  for (const file of present) if (file !== "bundle.json" && !listed.has(file)) throw new Error(`${file} is in the bundle but not in its manifest.`);
  if (!manifest.datasetIncluded && present.some((file) => file.startsWith("dataset/"))) throw new Error("The bundle holds training data that its manifest does not declare.");
  return manifest;
}
