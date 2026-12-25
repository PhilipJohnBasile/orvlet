import { stat } from "node:fs/promises";
import type { TrainingRequest } from "@orvlet/shared/train-and-export";

/**
 * Small helpers shared by the export jobs in trainingExports.ts and their sibling job runners
 * (which import them through trainingExports.ts, as before): path existence and output folder
 * naming, the MLX quantize option check, and reading a finished worker step's result.
 */

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** A folder name under the models folder for a new model. */
export function modelFolderName(name: string): string {
  return name.trim().replace(/\s+/gu, "-").replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 80);
}

export function mlxQuantizeOptions(request: Extract<TrainingRequest, { op: "quantizeMlx" }>) {
  const method = request.method ?? "uniform";
  if (method === "oq" && (!request.oqLevel || request.jangProfile)) throw new Error("Choose one oQ level without a JANG profile.");
  if (method === "palette") {
    if (request.oqLevel || request.jangProfile || request.bits !== 4 || request.groupSize !== 32) {
      throw new Error("MXFP4 uses its fixed four-bit, group-size-32 format.");
    }
    return { bits: 4, groupSize: 32, method } as const;
  }
  if (method === "nvfp4") {
    if (request.oqLevel || request.jangProfile || request.bits !== 4 || request.groupSize !== 16) {
      throw new Error("NVFP4 uses its fixed four-bit, group-size-16 format.");
    }
    return { bits: 4, groupSize: 16, method } as const;
  }
  if (method === "jang") {
    if (!request.jangProfile || request.oqLevel || request.groupSize && request.groupSize !== 64) throw new Error("Choose one supported JANG profile at group size 64.");
    return { bits: request.bits, groupSize: 64, method, jangProfile: request.jangProfile } as const;
  }
  if (method === "uniform" && (request.oqLevel || request.jangProfile)) throw new Error("An oQ level or JANG profile requires its matching method.");
  const oqBits = { "2": 2, "2.5": 2, "2.7": 2, "3": 3, "3.5": 3, "4": 4, "5": 5, "6": 6 } as const;
  if (method === "oq") {
    const bits = oqBits[request.oqLevel!];
    if (request.bits !== bits || request.groupSize && request.groupSize !== 64) throw new Error("The selected oQ level, base bits, and group size must match.");
    return { bits, groupSize: 64, method, oqLevel: request.oqLevel! } as const;
  }
  return { bits: request.bits, groupSize: request.groupSize ?? 64, method } as const;
}

export function failure(step: string, result: { code: number | null; signal: string | null; lines: string[]; spawnError?: string }): string {
  const reported = result.lines
    .map((line) => {
      try {
        const value = JSON.parse(line) as { event?: string; message?: string };
        return value.event === "error" ? value.message : undefined;
      } catch {
        return undefined;
      }
    })
    .find((message) => message);
  if (reported) return `${step}: ${reported}`;
  if (result.spawnError) return `${step}: ${result.spawnError}`;
  return `${step} failed (${result.signal ? `signal ${result.signal}` : `exit code ${result.code ?? "unknown"}`}). The job's worker.log has the details.`;
}

export function ok(result: { code: number | null; lines: string[] }): boolean {
  return result.code === 0 && !result.lines.some((line) => line.includes('"event":"error"'));
}
