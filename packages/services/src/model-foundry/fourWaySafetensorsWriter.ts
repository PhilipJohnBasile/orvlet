// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure-CPU Model Foundry 4-way isolated safetensors shard writer (row #3451;
 * specs/model-foundry.md, specs/dec-2026-audit-council-upgrades.md).
 * Consumes `emitFourWayIsolatedShardPlan()` as the single authority for shard layout,
 * lazy multimodal vision isolation, SSD-mmapped PLE ngram table tagging, and Switch-MoE
 * MTP contract metadata, writing standard `.safetensors` shards + `model.safetensors.index.json`
 * + `four-way-shard-plan.json` atomically with zero synchronous I/O.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  shapeElements,
  weightDtypeBytes,
  writeWeightValue,
  type WeightDtype,
} from "@orvlet/shared/weight-space";
import {
  emitFourWayIsolatedShardPlan,
  type FourWayIsolatedShardPlan,
  type FourWayShardGroup,
  type FourWayShardPlanInput,
} from "./mtplxAndFrontierPack.js";

export type FourWayShardRole = FourWayShardGroup["role"];

export interface SafetensorsTensorWriteSpec {
  readonly name: string;
  readonly dtype: WeightDtype;
  readonly shape: readonly number[];
  readonly values: readonly number[];
  /** Optional explicit shard role override; defaults to `classifyFourWayShardRole(name)`. */
  readonly role?: FourWayShardRole;
}

export interface WrittenFourWayShard {
  readonly file: string;
  readonly role: FourWayShardRole;
  readonly tensorNames: readonly string[];
  readonly byteLength: number;
  readonly sha256: string;
  readonly lazyLoadOnMultimodalOnly: boolean;
  readonly ssdMmapFNocache: boolean;
  readonly quantFormat: string;
}

export interface FourWaySafetensorsWriteResult {
  readonly schema: "orvlet.foundry.four_way_safetensors_write.v1";
  readonly outputDir: string;
  readonly plan: FourWayIsolatedShardPlan;
  readonly indexPath: string;
  readonly planPath: string;
  readonly writtenShards: readonly WrittenFourWayShard[];
  readonly weightMap: Readonly<Record<string, string>>;
  readonly totalBytes: number;
}

const VISION_TENSOR_RE =
  /(?:^|\.)(?:vision_tower|vision_model|vision_encoder|visual|mm_projector|multi_modal_projector|image_newline)(?:\.|$)/iu;
const MTP_TENSOR_RE = /(?:^|\.)(?:mtp|mtp_head|mtp_heads|mtp_layers|mtp_norm|mtp_fc)(?:[._\d]|$)/iu;
const PLE_TENSOR_RE =
  /(?:^|\.)(?:ngram|ngram_table|ple|ple_embed|per_layer_embed|per_layer_embeddings)(?:[._\d]|$)/iu;

/** Classifies a checkpoint tensor name into one of the four MTPLX v3.0.0 isolated shard roles. */
export function classifyFourWayShardRole(tensorName: string): FourWayShardRole {
  if (VISION_TENSOR_RE.test(tensorName)) return "vision-tower";
  if (MTP_TENSOR_RE.test(tensorName)) return "mtp-sidecar";
  if (PLE_TENSOR_RE.test(tensorName)) return "ple-ngram-table";
  return "language-backbone";
}

function assertSafeShardFilename(name: string): void {
  if (!/^[^/\\]+\.safetensors$/u.test(name) || name.startsWith("._") || name.includes("..")) {
    throw new Error(`Unsafe or AppleDouble safetensors shard filename refused: ${JSON.stringify(name)}`);
  }
}

function tensorPayloadBytes(spec: SafetensorsTensorWriteSpec): number {
  if (!spec.name.trim() || spec.name === "__metadata__") {
    throw new Error(`Invalid tensor name: ${JSON.stringify(spec.name)}`);
  }
  if (spec.shape.length === 0 || spec.shape.some((dim) => !Number.isInteger(dim) || dim <= 0)) {
    throw new Error(`Tensor '${spec.name}' must have a non-empty positive integer shape.`);
  }
  const expectedElements = shapeElements(spec.shape);
  if (spec.values.length !== expectedElements) {
    throw new Error(`Tensor '${spec.name}' expects ${expectedElements} values for shape [${spec.shape.join(", ")}], got ${spec.values.length}.`);
  }
  return expectedElements * weightDtypeBytes(spec.dtype);
}

/**
 * Serializes a non-empty list of tensors into standard binary safetensors format
 * (8-byte LE header length + UTF-8 JSON header + contiguous little-endian tensor payload).
 */
export function serializeSafetensorsBuffer(
  tensors: readonly SafetensorsTensorWriteSpec[],
  metadata: Readonly<Record<string, string>> = {},
): Buffer {
  if (tensors.length === 0) {
    throw new Error("Cannot serialize an empty safetensors shard.");
  }
  const sorted = [...tensors].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set<string>();
  const headerObj: Record<string, unknown> = {
    __metadata__: { format: "pt", ...metadata },
  };
  let offset = 0;
  const sizes: number[] = [];
  for (const spec of sorted) {
    if (seen.has(spec.name)) throw new Error(`Duplicate tensor name '${spec.name}' in safetensors shard.`);
    seen.add(spec.name);
    const bytes = tensorPayloadBytes(spec);
    headerObj[spec.name] = {
      dtype: spec.dtype,
      shape: [...spec.shape],
      data_offsets: [offset, offset + bytes],
    };
    sizes.push(bytes);
    offset += bytes;
  }

  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const totalBuffer = Buffer.allocUnsafe(8 + headerBytes.byteLength + offset);
  totalBuffer.writeBigUInt64LE(BigInt(headerBytes.byteLength), 0);
  headerBytes.copy(totalBuffer, 8);

  const dataBase = 8 + headerBytes.byteLength;
  const view = new DataView(totalBuffer.buffer, totalBuffer.byteOffset, totalBuffer.byteLength);
  let cursor = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const spec = sorted[i]!;
    const stride = weightDtypeBytes(spec.dtype);
    for (let j = 0; j < spec.values.length; j += 1) {
      writeWeightValue(view, dataBase + cursor + j * stride, spec.dtype, spec.values[j]!);
    }
    cursor += sizes[i]!;
  }
  return totalBuffer;
}

async function atomicWriteFile(targetPath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function distributeLanguageTensors(
  tensors: readonly SafetensorsTensorWriteSpec[],
  shardFiles: readonly string[],
): Map<string, SafetensorsTensorWriteSpec[]> {
  const buckets = new Map<string, SafetensorsTensorWriteSpec[]>();
  if (tensors.length === 0) return buckets;
  const activeCount = Math.min(shardFiles.length, tensors.length);
  const bucketSizes = Array.from({ length: activeCount }, () => 0);
  const bucketLists: SafetensorsTensorWriteSpec[][] = Array.from({ length: activeCount }, () => []);
  const sorted = [...tensors].sort((a, b) => tensorPayloadBytes(b) - tensorPayloadBytes(a) || (a.name < b.name ? -1 : 1));
  for (const spec of sorted) {
    let bestIdx = 0;
    for (let i = 1; i < activeCount; i += 1) {
      if (bucketSizes[i]! < bucketSizes[bestIdx]!) bestIdx = i;
    }
    bucketLists[bestIdx]!.push(spec);
    bucketSizes[bestIdx]! += tensorPayloadBytes(spec);
  }
  for (let i = 0; i < activeCount; i += 1) {
    buckets.set(shardFiles[i]!, bucketLists[i]!);
  }
  return buckets;
}

/**
 * Writes a 4-way isolated safetensors checkpoint directory using `emitFourWayIsolatedShardPlan()`:
 * language backbone (`model-00001-of-NNNNN.safetensors`), SSD-mmapped PLE ngram table
 * (`ngram-table.safetensors`), Switch-MoE MTP sidecar (`mtp.safetensors`), and lazy BF16
 * vision tower (`model-vision.safetensors`), plus `model.safetensors.index.json` and
 * `four-way-shard-plan.json`. Atomic async I/O only.
 */
export async function writeFourWayIsolatedSafetensors(input: {
  readonly outputDir: string;
  readonly planInput: FourWayShardPlanInput;
  readonly tensors: readonly SafetensorsTensorWriteSpec[];
  readonly extraMetadata?: Readonly<Record<string, string>>;
}): Promise<FourWaySafetensorsWriteResult> {
  if (!input.outputDir.trim() || input.outputDir.includes("\0")) {
    throw new Error("Four-way safetensors writer requires a valid outputDir.");
  }
  if (input.tensors.length === 0) {
    throw new Error("Four-way safetensors writer requires at least one tensor.");
  }
  const seenNames = new Set<string>();
  for (const spec of input.tensors) {
    tensorPayloadBytes(spec);
    if (seenNames.has(spec.name)) throw new Error(`Duplicate tensor name '${spec.name}' across checkpoint.`);
    seenNames.add(spec.name);
  }

  const plan = emitFourWayIsolatedShardPlan(input.planInput);
  const groupByRole = new Map<FourWayShardRole, FourWayShardGroup>(plan.groups.map((g) => [g.role, g]));
  for (const group of plan.groups) {
    for (const file of group.files) assertSafeShardFilename(file);
  }

  const byRole = new Map<FourWayShardRole, SafetensorsTensorWriteSpec[]>([
    ["language-backbone", []],
    ["ple-ngram-table", []],
    ["mtp-sidecar", []],
    ["vision-tower", []],
  ]);
  for (const spec of input.tensors) {
    const role = spec.role ?? classifyFourWayShardRole(spec.name);
    byRole.get(role)!.push(spec);
  }

  await mkdir(input.outputDir, { recursive: true });

  const fileAssignments: Array<{ file: string; group: FourWayShardGroup; tensors: SafetensorsTensorWriteSpec[] }> = [];
  const langGroup = groupByRole.get("language-backbone")!;
  for (const [file, list] of distributeLanguageTensors(byRole.get("language-backbone")!, langGroup.files)) {
    fileAssignments.push({ file, group: langGroup, tensors: list });
  }
  for (const role of ["ple-ngram-table", "mtp-sidecar", "vision-tower"] as const) {
    const list = byRole.get(role)!;
    if (list.length === 0) continue;
    const group = groupByRole.get(role)!;
    fileAssignments.push({ file: group.files[0]!, group, tensors: list });
  }

  const writtenShards: WrittenFourWayShard[] = [];
  const weightMap: Record<string, string> = {};
  let totalBytes = 0;

  for (const assignment of fileAssignments) {
    const shardMetadata: Record<string, string> = {
      ...input.extraMetadata,
      mtplx_version: "3.0.0",
      orvlet_schema: plan.schema,
      orvlet_model_id: plan.modelId,
      orvlet_shard_role: assignment.group.role,
      orvlet_quant_format: assignment.group.quantFormat,
      lazy_load_on_multimodal_only: String(assignment.group.lazyLoadOnMultimodalOnly),
      ssd_mmap_f_nocache: String(assignment.group.ssdMmapFNocache),
      ...(assignment.group.role === "mtp-sidecar"
        ? {
            mtp_arch_id: plan.mtpContract.archId,
            mtp_depth_max: String(plan.mtpContract.mtpDepthMax),
            mtp_hidden_variant: plan.mtpContract.hiddenVariant,
            mtp_concat_order: plan.mtpContract.concatOrder,
            mtp_position_mode: plan.mtpContract.mtpPositionMode,
            mtp_stale_dec4_warning: String(plan.mtpContract.staleDec4WeightWarning),
          }
        : {}),
    };
    const buffer = serializeSafetensorsBuffer(assignment.tensors, shardMetadata);
    await atomicWriteFile(join(input.outputDir, assignment.file), buffer);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const tensorNames = assignment.tensors.map((t) => t.name).sort();
    for (const name of tensorNames) weightMap[name] = assignment.file;
    totalBytes += buffer.byteLength;
    writtenShards.push({
      file: assignment.file,
      role: assignment.group.role,
      tensorNames,
      byteLength: buffer.byteLength,
      sha256,
      lazyLoadOnMultimodalOnly: assignment.group.lazyLoadOnMultimodalOnly,
      ssdMmapFNocache: assignment.group.ssdMmapFNocache,
      quantFormat: assignment.group.quantFormat,
    });
  }

  const indexPath = join(input.outputDir, "model.safetensors.index.json");
  await atomicWriteFile(
    indexPath,
    `${JSON.stringify(
      {
        metadata: {
          total_size: totalBytes,
          schema: plan.schema,
          model_id: plan.modelId,
          mtplx_version: "3.0.0",
          text_only_uma_saved_gib: plan.textOnlyUmaSavedGib,
        },
        weight_map: weightMap,
      },
      null,
      2,
    )}\n`,
  );

  const planPath = join(input.outputDir, "four-way-shard-plan.json");
  await atomicWriteFile(
    planPath,
    `${JSON.stringify(
      {
        ...plan,
        indexFile: "model.safetensors.index.json",
        totalBytes,
        writtenShards,
      },
      null,
      2,
    )}\n`,
  );

  return {
    schema: "orvlet.foundry.four_way_safetensors_write.v1",
    outputDir: input.outputDir,
    plan,
    indexPath,
    planPath,
    writtenShards,
    weightMap,
    totalBytes,
  };
}
