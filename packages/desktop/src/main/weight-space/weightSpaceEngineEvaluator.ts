// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { RunWspKldQuantizeOptions, WspKldEvaluatorPort } from "@orvlet/services/weight-space/wspKldQuantizeService";

const execute = promisify(execFile);

export async function engineEvaluatorOptions(checkpoint: string, binary: string | undefined):
Promise<Pick<RunWspKldQuantizeOptions, "evaluator" | "evaluatorProvenance">> {
  if (!binary) return {};
  const directory = dirname(checkpoint);
  try {
    await access(binary, constants.X_OK);
    await access(join(directory, "config.json"), constants.R_OK);
    try {
      await access(join(directory, "tokenizer.json"), constants.R_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await access(join(directory, "tokenizer.model"), constants.R_OK);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  const evaluator: WspKldEvaluatorPort = {
    async evaluate({ recipe, shards, probes }) {
      const scratch = await mkdtemp(join(tmpdir(), "orvlet-wsp-"));
      try {
        const input = join(scratch, "input.json");
        const output = join(scratch, "logits.f32");
        await writeFile(input, JSON.stringify({ allocations: recipe.allocations, shards, probes }), { mode: 0o600 });
        await execute(binary, ["quantize-mlx", "--wsp-logits", "--input", directory, "--recipe", input, "--output", output], {
          env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" }, timeout: 300_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
        });
        const handle = await open(output, "r");
        try {
          const size = (await handle.stat()).size;
          const header = Buffer.alloc(12);
          const { bytesRead } = await handle.read(header, 0, header.length, 0);
          if (bytesRead !== header.length || header.toString("ascii", 0, 4) !== "WSP1" || header.readUInt32LE(4) !== probes.length) {
            throw new Error("Malformed engine forward-pass output header.");
          }
          const vocab = header.readUInt32LE(8);
          if (size !== 12 + 2 * probes.length * vocab * 4 || vocab < 2 || vocab > 262144) throw new Error("Malformed engine forward-pass logit dimensions.");
          const bytes = await handle.readFile();
          if (bytes.length !== size) throw new Error("Incomplete engine logit output.");
          const floats = new Float32Array(bytes.buffer.slice(bytes.byteOffset + 12, bytes.byteOffset + size));
          const rows = Array.from({ length: probes.length * 2 }, (_, i) => floats.subarray(i * vocab, (i + 1) * vocab));
          return { referenceLogits: rows.slice(0, probes.length), candidateLogits: rows.slice(probes.length) };
        } finally {
          await handle.close();
        }
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  };
  return { evaluator, evaluatorProvenance: { kind: "orvlet-engine-forward", label: "Orvlet Engine forward-pass KLD",
    note: "Full-vocabulary next-token logits at the final token of each local calibration prompt, before and after affine weight quantization." } };
}
