// Previewing and applying weight-space edits (ledger row 3016). An apply copies the source file,
// changes only the named tensor ranges, writes the edit into .orvlet/weight-space, and signs a
// receipt that carries the exact diff and changed fraction. Nothing trains; no other byte moves.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import {
  combineTensorDiffs,
  editedWeightValue,
  formatChangedFraction,
  normalizeWeightEdit,
  readWeightValue,
  writeWeightValue,
  WeightEditError,
  weightDtypeBytes,
  type TensorDiff,
  type WeightApplyResult,
  type WeightEdit,
  type WeightEditPreview,
  type WeightNextTokenProbe,
  type WeightSpaceBudget,
  type WeightSpaceMode,
  type WeightSpaceReceipt,
} from "@orvlet/shared/weight-space";
import { tensorRef, type LoadedWeightFile, type WeightTensorRef } from "./weightSpaceLoad.js";
import { writeNpz } from "./weightSpaceNpz.js";
import { evaluatePolicy, readPolicyScene } from "./weightSpacePolicy.js";
import { receiptDirectory, signReceipt } from "./weightSpaceReceipt.js";

export function archiveStamp(at = new Date()): string {
  return at.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

function forEachEditedIndex(ref: WeightTensorRef, edit: WeightEdit, visit: (index: number) => void): void {
  const dimensions = ref.shape.length;
  const columns = dimensions === 1 ? (ref.shape[0] ?? 0) : (ref.shape[dimensions - 1] ?? 0);
  const rows = dimensions === 1 ? 1 : ref.shape.slice(0, -1).reduce((total, size) => total * size, 1);
  if (edit.axis === "rows" && dimensions > 1) {
    for (let row = edit.from; row < edit.to; row += 1) {
      for (let column = 0; column < columns; column += 1) visit(row * columns + column);
    }
    return;
  }
  for (let row = 0; row < rows; row += 1) {
    for (let column = edit.from; column < edit.to; column += 1) visit(row * columns + column);
  }
}

function normalizedByTensor(loaded: LoadedWeightFile, edits: readonly WeightEdit[]) {
  const groups = new Map<string, { ref: WeightTensorRef; edits: ReturnType<typeof normalizeWeightEdit>[] }>();
  for (const edit of edits) {
    const ref = tensorRef(loaded, edit.tensor);
    const normalized = normalizeWeightEdit(edit, { name: ref.name, shape: ref.shape, dtype: ref.dtype });
    const group = groups.get(ref.name) ?? { ref, edits: [] };
    group.edits.push(normalized);
    groups.set(ref.name, group);
  }
  return groups;
}

export async function previewWeightEdits(loaded: LoadedWeightFile, edits: readonly WeightEdit[]): Promise<WeightEditPreview> {
  const groups = normalizedByTensor(loaded, edits);
  const tensors: WeightEditPreview["tensors"] = [];
  const samples: WeightEditPreview["samples"] = [];
  let changedParameters = 0;
  for (const { ref, edits: group } of groups.values()) {
    let changed = 0;
    for (const edit of group) {
      changed += edit.changed;
      if (samples.length >= 12) continue;
      const view = new DataView(ref.data.buffer, ref.data.byteOffset, ref.data.byteLength);
      const size = weightDtypeBytes(ref.dtype);
      const columns = ref.shape.length === 1 ? (ref.shape[0] ?? 0) : (ref.shape[ref.shape.length - 1] ?? 0);
      for (let row = 0; row < Math.min(ref.shape.length === 1 ? 1 : 3, ref.shape[0] ?? 1); row += 1) {
        if (samples.length >= 12) break;
        const index = row * columns + edit.from;
        const before = readWeightValue(view, index * size, ref.dtype);
        samples.push({ tensor: ref.name, row, column: edit.from, before, after: editedWeightValue(before, edit) });
      }
    }
    tensors.push({ name: ref.name, changed, total: ref.elements });
    changedParameters += changed;
  }
  return {
    edits: [...groups.values()].flatMap((group) => group.edits),
    tensors,
    changedParameters,
    totalParameters: loaded.parameterCount,
    changedFraction: loaded.parameterCount > 0 ? changedParameters / loaded.parameterCount : 0,
    samples,
  };
}

export interface ApplyOptions {
  workspacePath: string;
  mode: WeightSpaceMode;
  note?: string;
  failure?: string;
  budget?: WeightSpaceBudget;
  kernel?: WeightSpaceReceipt["kernel"];
  probe?: (sourcePath: string, editedPath: string) => Promise<WeightNextTokenProbe | undefined>;
  /** A policy scene: the base and the edited copy are both run over its episodes and the receipt records both (row 3013). */
  scenePath?: string;
}

export async function applyWeightEdits(
  path: string,
  loaded: LoadedWeightFile,
  edits: readonly WeightEdit[],
  options: ApplyOptions,
): Promise<WeightApplyResult> {
  const sourceSha = createHash("sha256").update(loaded.bytes).digest("hex");
  const scene = options.scenePath ? await readPolicyScene(options.scenePath) : undefined;
  // The edit below changes `loaded` in place, so the base is evaluated first.
  const baseEvaluation = scene ? evaluatePolicy(loaded, scene.scene, scene.sha256) : undefined;
  const groups = normalizedByTensor(loaded, edits);
  const diffs: TensorDiff[] = [];
  for (const { ref, edits: group } of groups.values()) {
    const view = new DataView(ref.data.buffer, ref.data.byteOffset, ref.data.byteLength);
    const size = weightDtypeBytes(ref.dtype);
    let changed = 0;
    let maxAbsDelta = 0;
    let squared = 0;
    for (const edit of group) {
      forEachEditedIndex(ref, edit, (index) => {
        const before = readWeightValue(view, index * size, ref.dtype);
        writeWeightValue(view, index * size, ref.dtype, editedWeightValue(before, edit));
        const after = readWeightValue(view, index * size, ref.dtype);
        const delta = after - before;
        if (delta !== 0) {
          changed += 1;
          squared += delta * delta;
          if (Math.abs(delta) > maxAbsDelta) maxAbsDelta = Math.abs(delta);
        }
      });
    }
    diffs.push({ name: ref.name, changed, total: ref.elements, maxAbsDelta, l2Delta: Math.sqrt(squared) });
  }
  const diff = combineTensorDiffs(diffs, loaded.parameterCount);
  const appliedEdits: WeightEdit[] = [...groups.values()].flatMap(({ edits: group }) =>
    group.map(({ tensor, op, axis, from, to, factor }) => ({ tensor, op, axis, from, to, factor })));
  const outputBytes = loaded.format === "npz"
    ? writeNpz([...loaded.refs.values()].map((ref) => ({ name: ref.name, dtype: ref.dtype, shape: ref.shape, data: ref.data })))
    : loaded.bytes;
  const stamp = archiveStamp();
  const outputDirectory = join(options.workspacePath, ".orvlet", "weight-space", "edits");
  const receiptPathDirectory = receiptDirectory(options.workspacePath);
  await mkdir(outputDirectory, { recursive: true });
  await mkdir(receiptPathDirectory, { recursive: true });
  const editedPath = join(outputDirectory, `${stamp}-${basename(path)}`);
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-weight-write-"));
  try {
    const staging = join(temporary, basename(editedPath));
    await writeFile(staging, outputBytes, { mode: 0o600 });
    await rename(staging, editedPath);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const editedSha = createHash("sha256").update(outputBytes).digest("hex");
  const editedEvaluation = scene ? evaluatePolicy(loaded, scene.scene, scene.sha256) : undefined;
  let probe: WeightNextTokenProbe | undefined;
  let probeSkipped: string | undefined;
  if (loaded.forwardable && options.probe) {
    try {
      probe = await options.probe(path, editedPath);
    } catch (failure) {
      probeSkipped = `The next-token probe did not run: ${failure instanceof Error ? failure.message : String(failure)}`;
    }
  } else if (!loaded.forwardable) {
    probeSkipped = "The next-token probe runs for Llama safetensors with config.json and tokenizer.json beside them.";
  }
  const unsigned: Omit<WeightSpaceReceipt, "receiptHash" | "signature"> = {
    version: 1,
    kind: "weight-space-edit",
    createdAt: new Date().toISOString(),
    mode: options.mode,
    source: {
      path,
      sha256: sourceSha,
      bytes: loaded.bytes.byteLength,
      format: loaded.format,
      tensorCount: loaded.refs.size,
      parameterCount: loaded.parameterCount,
    },
    edited: { path: editedPath, sha256: editedSha, bytes: outputBytes.byteLength },
    edits: appliedEdits,
    diff,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.failure ? { failure: options.failure } : {}),
    ...(options.note ? { note: options.note } : {}),
    ...(options.kernel ? { kernel: options.kernel } : {}),
    ...(probe ? { probe } : {}),
    ...(baseEvaluation && editedEvaluation
      ? { evaluation: { sceneSha256: baseEvaluation.sceneSha256, episodes: baseEvaluation.episodes, baseSuccesses: baseEvaluation.successes, editedSuccesses: editedEvaluation.successes } }
      : {}),
  };
  const receipt = await signReceipt(options.workspacePath, unsigned);
  const receiptPath = join(receiptPathDirectory, `${stamp}-${options.mode}.json`);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return {
    editedPath,
    receiptPath,
    receipt,
    diff,
    changedFractionLabel: formatChangedFraction(diff.changedFraction),
    ...(probe ? { probe } : {}),
    ...(probeSkipped ? { probeSkipped } : {}),
  };
}

export function assertEdits(edits: readonly WeightEdit[]): void {
  if (edits.length === 0) throw new WeightEditError("Add at least one tensor edit.");
  if (edits.length > 64) throw new WeightEditError("At most 64 edits are applied at once.");
}
