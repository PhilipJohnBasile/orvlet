// Runtime loading of local qualification receipts (rows 1594/1595,
// specs/predictive-router-and-harness-rows1594-1596.md, "Runtime receipt loading"): the
// filesystem and hashing half of the pure gate in `qualification-receipt.ts`. Receipts the user
// produced with the qualification runner live under Orvlet's data root; each one is
// runtime-validated, content-hash verified, re-derived through the pure gate, and checked
// against the checkpoint bytes currently on disk before any of its entries may enter the live
// predictive-router registry. Fail-closed throughout: any mismatch contributes nothing, an
// absent directory is an empty registry, and nothing here ever throws into app startup.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import { adaptiveModelKey } from "./adaptive-routing.js";
import type { CapabilityRegistryEntry, PredictiveRoutingSetting } from "./predictive-routing.js";
import {
  canonicalQualificationReceiptJson,
  qualificationCandidateModelRef,
  qualificationReceiptEntriesMatch,
  qualificationReceiptSchema,
  qualificationRevisionInput,
  withQualificationRegistryEntries,
  type QualificationCandidate,
  type QualificationReceipt,
} from "./qualification-receipt.js";

/** Bounds keep a hostile or accidental directory dump from slowing startup: receipts are small. */
const MAX_RECEIPT_FILES = 64;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;

/** `{ORVLET_DATA_BASE_DIR or home}/.orvlet/qualification`: where runtime receipts live. */
export function defaultQualificationReceiptsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "qualification");
}

/** `{ORVLET_DATA_BASE_DIR or home}/.orvlet/models`: the Orvlet Engine models folder. */
export function defaultEngineModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet", "models");
}

/** `OLLAMA_MODELS` or `~/.ollama/models`: the local Ollama store the Ollama lane reads. */
export function defaultOllamaModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OLLAMA_MODELS?.trim() || join(homedir(), ".ollama", "models");
}

/**
 * The runtime path the runner writes one run's receipt to; same file name as the repo copy. A
 * label keeps several runs on one day (for example one per lane) from overwriting each other.
 */
export function qualificationRuntimeReceiptPath(dir: string, runDate: string, label?: string): string {
  return join(dir, `predictive-qualification-row1594-${runDate}${label ? `-${label}` : ""}.json`);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * True only when the checkpoint bytes on disk still hash to the candidate's recorded revision:
 * the recorded weight files are exactly the *.safetensors present, each with its recorded size
 * and SHA-256, and the revision recomputes. Any other state — moved, edited, partial, or a
 * recorded name that is not a plain file name — is stale and does not qualify.
 */
async function revisionMatchesDisk(
  receipt: QualificationReceipt,
  candidate: QualificationCandidate,
): Promise<boolean> {
  if (candidate.lane === "ollama") return ollamaRevisionMatchesDisk(receipt, candidate);
  const weights = candidate.weights;
  if (!candidate.revision || !weights || weights.length === 0) return false;
  if (basename(candidate.localDirName) !== candidate.localDirName) return false;
  const recordedFiles = weights.map((weight) => weight.file);
  if (recordedFiles.some((file) => basename(file) !== file)) return false;
  const dir = join(receipt.runner.modelsRoot, candidate.localDirName);
  const onDisk = (await readdir(dir)).filter((name) => name.endsWith(".safetensors")).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify([...recordedFiles].sort())) return false;
  const fresh: { file: string; sha256: string }[] = [];
  for (const weight of weights) {
    const path = join(dir, weight.file);
    const info = await stat(path);
    if (info.size !== weight.bytes) return false;
    // Fast path (spec "Freshness fast path"): unchanged size and mtime trust the recorded hash;
    // anything else, or an entry without a recorded mtime, is fully re-hashed.
    const sha256 =
      weight.mtimeMs !== undefined && info.mtimeMs === weight.mtimeMs
        ? weight.sha256
        : await sha256File(path);
    if (sha256 !== weight.sha256) return false;
    fresh.push({ file: weight.file, sha256 });
  }
  return `sha256:${sha256Hex(qualificationRevisionInput(fresh))}` === candidate.revision;
}

/**
 * Ollama lane freshness: the manifest still hashes to the recorded revision (its own digest) and
 * the model layer blob exists with the recorded size. The manifest path must stay inside the
 * Ollama models directory; anything else is stale.
 */
async function ollamaRevisionMatchesDisk(
  receipt: QualificationReceipt,
  candidate: QualificationCandidate,
): Promise<boolean> {
  const ollama = candidate.ollama;
  const modelsDir = receipt.runner.ollamaModelsDir;
  if (!ollama || !modelsDir || !candidate.revision) return false;
  if (isAbsolute(ollama.manifestPath) || normalize(ollama.manifestPath).startsWith("..")) return false;
  const manifestPath = resolve(modelsDir, ollama.manifestPath);
  if (!manifestPath.startsWith(resolve(modelsDir))) return false;
  const manifest = await readFile(manifestPath);
  if (`sha256:${createHash("sha256").update(manifest).digest("hex")}` !== candidate.revision) return false;
  // The manifest is hash-verified above, so the weight layers it lists are the measured ones:
  // every blob must exist with its listed size, and the total must equal the recorded bytes.
  const parsed = JSON.parse(manifest.toString("utf8")) as {
    layers?: { mediaType?: string; digest?: string; size?: number }[];
  };
  const weightLayers = (parsed.layers ?? []).filter(
    (layer) =>
      layer.mediaType === "application/vnd.ollama.image.model" ||
      layer.mediaType === "application/vnd.ollama.image.tensor",
  );
  if (weightLayers.length === 0) return false;
  if (ollama.modelLayerDigest && (weightLayers.length !== 1 || weightLayers[0]!.digest !== ollama.modelLayerDigest))
    return false;
  let total = 0;
  for (const layer of weightLayers) {
    if (!layer.digest || !/^sha256:[0-9a-f]{64}$/u.test(layer.digest) || !layer.size) return false;
    if ((await stat(join(modelsDir, "blobs", layer.digest.replace(":", "-")))).size !== layer.size) return false;
    total += layer.size;
  }
  return total === ollama.modelLayerBytes;
}

interface LoadedReceipt {
  runDate: string;
  entries: CapabilityRegistryEntry[];
}

/** One receipt file's still-fresh entries; none when the file fails any check. Never throws. */
async function entriesFromReceiptFile(
  path: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<LoadedReceipt> {
  const none: LoadedReceipt = { runDate: "", entries: [] };
  try {
    if ((await stat(path)).size > MAX_RECEIPT_BYTES) return none;
    const parsed = qualificationReceiptSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
    if (!parsed.success) return none;
    const receipt = parsed.data;
    const recomputed = `sha256:${sha256Hex(canonicalQualificationReceiptJson(receipt))}`;
    if (recomputed !== receipt.contentHash) return none;
    if (!qualificationReceiptEntriesMatch(receipt)) return none;
    const entries: CapabilityRegistryEntry[] = [];
    for (const candidate of receipt.candidates) {
      if (candidate.status !== "qualified") continue;
      const ref = qualificationCandidateModelRef(candidate);
      if (!ref) continue;
      const own = receipt.registryEntries.find(
        (row) =>
          row.model.providerId === ref.providerId &&
          row.model.modelId === ref.modelId &&
          row.revision === candidate.revision,
      );
      if (!own) continue;
      if (!(await revisionMatchesDisk(receipt, candidate))) continue;
      // Engine bindings hold only while the receipt's models root is this runtime's engine
      // folder; a receipt recorded against another root keeps its entry but binds nothing.
      if (
        candidate.lane === "mlx-lm" &&
        own.catalogBindings &&
        resolve(receipt.runner.modelsRoot) !== resolve(defaultEngineModelsDir(env))
      ) {
        const { catalogBindings: _dropped, ...unbound } = own;
        entries.push(unbound);
        continue;
      }
      entries.push(own);
    }
    return { runDate: receipt.runDate, entries };
  } catch {
    return none;
  }
}

export interface LoadQualificationRegistryOptions {
  /** Receipt directory; defaults to `defaultQualificationReceiptsDir(env)`. */
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Every registry entry the runtime receipts in the directory honestly support right now.
 * Files are applied oldest run first, so a later run's entry for a model replaces an earlier
 * one (the same rule as `buildCapabilityRegistry`). An absent or unreadable directory, and
 * every invalid, tampered or stale receipt in it, contribute nothing.
 */
export async function loadQualificationRegistryEntries(
  options: LoadQualificationRegistryOptions = {},
): Promise<CapabilityRegistryEntry[]> {
  const dir = options.dir ?? defaultQualificationReceiptsDir(options.env);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const dated: { runDate: string; name: string; entries: CapabilityRegistryEntry[] }[] = [];
  for (const name of names.slice(0, MAX_RECEIPT_FILES)) {
    const loaded = await entriesFromReceiptFile(join(dir, name), options.env);
    if (loaded.entries.length > 0) dated.push({ ...loaded, name });
  }
  dated.sort((a, b) =>
    a.runDate !== b.runDate ? (a.runDate < b.runDate ? -1 : 1) : a.name < b.name ? -1 : 1,
  );
  const byModel = new Map<string, CapabilityRegistryEntry>();
  for (const file of dated) {
    for (const entry of file.entries) byModel.set(adaptiveModelKey(entry.model), entry);
  }
  return [...byModel.values()];
}

/**
 * The setting the live router runs with: runtime receipt entries merged under the setting's
 * own inline registry. With the setting off or absent this returns it untouched and reads
 * nothing from disk, so off stays exactly today's behavior.
 */
export async function withRuntimeQualificationRegistry(
  setting: PredictiveRoutingSetting | undefined,
  options: LoadQualificationRegistryOptions = {},
): Promise<PredictiveRoutingSetting | undefined> {
  if (!setting?.enabled) return setting;
  return withQualificationRegistryEntries(setting, await loadQualificationRegistryEntries(options));
}
