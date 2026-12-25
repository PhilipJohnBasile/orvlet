// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Main's record beside a vision-language adapter bundle; the Orvlet Engine reads it at `load {adapter}`. */
export const VISION_ADAPTER_RECORD_NAME = ".orvlet-vlm-adapter.json";

export interface VisionAdapterRecord {
  readonly format: "orvlet.vlm-adapter";
  readonly version: 1;
  /** The adapter folder's name, which is also the engine's adapter id. */
  readonly id: string;
  readonly name: string;
  /** The Library (engine catalog) id of the vision-language base model it was trained on. */
  readonly baseModel: string;
  readonly method: "sft" | "grpo";
  readonly adapterSHA256: string;
  readonly evaluationPassed: boolean;
  readonly createdAt: number;
}

/**
 * Writes `.orvlet-vlm-adapter.json` for a vision-language job whose independent evaluation finished
 * (specs/train-vlm-grpo-row-1635.md, "Image chat with the adapter"). Written through a temporary
 * file and a rename, so the engine never reads half a record. Stopped or failed jobs get none, so a
 * partial adapter is never loadable.
 */
export async function writeVisionAdapterRecord(
  adapterDirectory: string,
  fields: Omit<VisionAdapterRecord, "format" | "version" | "adapterSHA256">,
): Promise<VisionAdapterRecord> {
  const adapterSHA256 = createHash("sha256").update(await readFile(join(adapterDirectory, "adapters.safetensors"))).digest("hex");
  const record: VisionAdapterRecord = { format: "orvlet.vlm-adapter", version: 1, ...fields, adapterSHA256 };
  const target = join(adapterDirectory, VISION_ADAPTER_RECORD_NAME);
  await writeFile(`${target}.part`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(`${target}.part`, target);
  return record;
}
