// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Row 523 (specs/train-mtp-adapters.md, "Train and export product path"): Main's admission check of
 * a Qwen3.5 MTP checkpoint, the MTP adapter record Main writes after validating the worker's
 * manifest, and the distinct MTP adapter library listing. The worker repeats the full tensor check.
 */
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MTP_ADAPTER_MANIFEST_NAME,
  MTP_ADAPTER_RECORD_NAME,
  MTP_ADAPTER_WEIGHTS_NAME,
  mtpAdapterManifestSchema,
  mtpAdapterRecordSchema,
  mtpManifestProblem,
  type MtpAdapterManifest,
  type MtpAdapterRecord,
  type MtpAdapterView,
} from "@orvlet/shared/train-and-export";
import { folderBytes, sha256File } from "./trainingData.js";

/**
 * Refuses a checkpoint the MTP trainer cannot use, before any job exists: Qwen3.5 text (root
 * `qwen3_5` or a `qwen3_5` root with a `qwen3_5_text` text config and no vision tower), exactly one
 * MTP layer, no experts, and an `mtp.safetensors` sidecar. Never inferred from the folder name.
 */
export async function mtpCheckpointProblem(modelPath: string): Promise<string | null> {
  let root: Record<string, unknown>;
  try {
    root = JSON.parse(await readFile(join(modelPath, "config.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return "The selected model has no readable config.json.";
  }
  const text = (root.text_config && typeof root.text_config === "object" ? root.text_config : root) as Record<string, unknown>;
  const rootType = root.model_type;
  const textType = text.model_type;
  const isQwen35 = rootType === "qwen3_5" && (text === root || textType === "qwen3_5_text") && root.vision_config === undefined;
  if (!isQwen35) return "MTP adapters train only on a Qwen3.5 text checkpoint with its own MTP head in this release.";
  if (text.mtp_num_hidden_layers !== 1) return "The checkpoint must have exactly one MTP layer (mtp_num_hidden_layers 1).";
  const experts = text.num_experts ?? 0;
  if (experts !== 0) return "Mixture-of-experts MTP heads are not supported.";
  const sidecar = await stat(join(modelPath, "mtp.safetensors")).catch(() => null);
  if (!sidecar?.isFile() || sidecar.size < 16) return "The checkpoint has no mtp.safetensors MTP head sidecar.";
  return null;
}

/** Reads and checks the worker's manifest against the job and the weights on disk. */
export async function readVerifiedMtpManifest(adapterDirectory: string, baseModel: string): Promise<MtpAdapterManifest> {
  const raw: unknown = JSON.parse(await readFile(join(adapterDirectory, MTP_ADAPTER_MANIFEST_NAME), "utf8"));
  const manifest = mtpAdapterManifestSchema.parse(raw);
  const weightsSHA256 = await sha256File(join(adapterDirectory, MTP_ADAPTER_WEIGHTS_NAME));
  const problem = mtpManifestProblem(manifest, { baseModel, weightsSHA256 });
  if (problem) throw new Error(problem);
  return manifest;
}

/** Writes Main's record (through a temporary file) once the manifest verified. */
export async function writeMtpAdapterRecord(
  adapterDirectory: string,
  fields: Omit<MtpAdapterRecord, "format" | "version" | "weightsSHA256" | "baseCheckpointSHA256" | "tokenizerSHA256" | "targets" | "rank" | "baseModel"> & { baseModel: string },
): Promise<MtpAdapterRecord> {
  const manifest = await readVerifiedMtpManifest(adapterDirectory, fields.baseModel);
  const record = mtpAdapterRecordSchema.parse({
    format: "orvlet.mtp-adapter-record",
    version: 1,
    ...fields,
    weightsSHA256: manifest.weightsSHA256,
    baseCheckpointSHA256: manifest.baseCheckpointSHA256,
    tokenizerSHA256: manifest.tokenizerSHA256,
    targets: manifest.targets,
    rank: manifest.rank,
  });
  await mkdir(adapterDirectory, { recursive: true, mode: 0o700 });
  const target = join(adapterDirectory, MTP_ADAPTER_RECORD_NAME);
  await writeFile(`${target}.part`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(`${target}.part`, target);
  return record;
}

/** MTP adapters with a valid record whose manifest still verifies, newest first. */
export async function listMtpAdapters(adaptersRoot: string): Promise<MtpAdapterView[]> {
  const views: MtpAdapterView[] = [];
  for (const entry of await readdir(adaptersRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const path = join(adaptersRoot, entry.name);
    try {
      const record = mtpAdapterRecordSchema.parse(JSON.parse(await readFile(join(path, MTP_ADAPTER_RECORD_NAME), "utf8")));
      if (record.id !== entry.name) continue;
      const manifest = await readVerifiedMtpManifest(path, record.baseModel);
      if (manifest.weightsSHA256 !== record.weightsSHA256) continue;
      views.push({ record, path, sizeBytes: await folderBytes(path) });
    } catch {
      // Still training, changed after recording, or not an MTP adapter.
    }
  }
  return views.sort((a, b) => b.record.createdAt - a.record.createdAt);
}
