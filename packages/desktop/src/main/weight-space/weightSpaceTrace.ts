// READ mode's reasoning trace (ledger row 3016): a person writes what the weights appear to encode,
// saves it beside the edit receipts, and gets a signed local record that names the exact file hash.
// No forward pass and no edit happens here.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { WeightSpaceMode, WeightSpaceReceipt } from "@orvlet/shared/weight-space";
import { loadWeightFile } from "./weightSpaceLoad.js";
import { archiveStamp } from "./weightSpaceEdit.js";
import { receiptDirectory, signReceipt } from "./weightSpaceReceipt.js";

export interface TraceResult {
  tracePath: string;
  receiptPath: string;
  receipt: WeightSpaceReceipt;
}

export async function saveReasoningTrace(
  path: string,
  workspacePath: string,
  trace: string,
  mode: WeightSpaceMode,
): Promise<TraceResult> {
  const loaded = await loadWeightFile(path);
  const sha256 = createHash("sha256").update(loaded.bytes).digest("hex");
  const stamp = archiveStamp();
  const traceDirectory = join(workspacePath, ".orvlet", "weight-space", "traces");
  const receipts = receiptDirectory(workspacePath);
  await mkdir(traceDirectory, { recursive: true });
  await mkdir(receipts, { recursive: true });
  const tracePath = join(traceDirectory, `${stamp}.md`);
  const document = `# Weight-space reasoning trace\n\n- File: ${basename(path)}\n- SHA-256: ${sha256}\n- Parameters: ${loaded.parameterCount.toLocaleString("en-US")}\n- Mode: ${mode}\n- Written: ${new Date().toISOString()}\n\n${trace.trim()}\n`;
  await writeFile(tracePath, document, { mode: 0o600 });
  const receipt = await signReceipt(workspacePath, {
    version: 1,
    kind: "weight-space-trace",
    createdAt: new Date().toISOString(),
    mode,
    source: {
      path,
      sha256,
      bytes: loaded.bytes.byteLength,
      format: loaded.format,
      tensorCount: loaded.refs.size,
      parameterCount: loaded.parameterCount,
    },
    edits: [],
    trace,
    note: "READ mode reasoning trace; no weights were changed and no forward pass ran.",
  });
  const receiptPath = join(receipts, `${stamp}-read.json`);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return { tracePath, receiptPath, receipt };
}
