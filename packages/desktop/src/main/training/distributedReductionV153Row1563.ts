import { createHash } from "node:crypto";
import type { DistributedRankEvent } from "@orvlet/shared/train-and-export";

export class RankFailure extends Error {
  constructor(
    readonly rank: number | null,
    readonly kind: "exited" | "lease-expired" | "rejected" | "protocol" | "limit" | "diverged" | "revision" | "setup",
    message: string,
  ) {
    super(message);
  }
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const decodeFloats = (text: string): Float32Array => {
  const bytes = Buffer.from(text, "base64");
  if (bytes.byteLength % 4 !== 0) throw new Error("gradient is not a float32 array");
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
};
export const encodeFloats = (values: Float32Array) => Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString("base64");
export const digestFloats = (values: Float32Array) => sha256(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));

export function reduceGradients(
  events: readonly Extract<DistributedRankEvent, { event: "gradient" }>[],
  maxGradientBytes: number,
  limit: (rank: number, step: number, detail: string) => void,
) {
  let length = -1;
  const decoded = events.map((event) => {
    if (event.gradient.length > maxGradientBytes) {
      limit(event.rank, event.step, `gradient payload ${event.gradient.length} bytes exceeds ${maxGradientBytes}`);
      throw new RankFailure(event.rank, "limit", `rank ${event.rank} gradient exceeds maxGradientBytes`);
    }
    let values: Float32Array;
    try {
      values = decodeFloats(event.gradient);
    } catch (error) {
      throw new RankFailure(event.rank, "protocol", error instanceof Error ? error.message : String(error));
    }
    if (digestFloats(values) !== event.gradientDigest) throw new RankFailure(event.rank, "protocol", `rank ${event.rank} gradient digest mismatch`);
    if (length >= 0 && values.length !== length) throw new RankFailure(event.rank, "protocol", "ranks disagree on gradient length");
    length = values.length;
    for (const value of values) {
      if (!Number.isFinite(value)) throw new RankFailure(event.rank, "protocol", `rank ${event.rank} sent a non-finite gradient`);
    }
    return values;
  });
  const total = events.reduce((sum, event) => sum + event.sampleCount, 0);
  const accumulator = new Float64Array(length);
  // Rank order and a float64 accumulator make the reduction deterministic.
  [...events.keys()]
    .sort((a, b) => events[a]!.rank - events[b]!.rank)
    .forEach((index) => {
      const weight = events[index]!.sampleCount / total;
      const values = decoded[index]!;
      for (let i = 0; i < length; i++) accumulator[i]! += values[i]! * weight;
    });
  const reduced = Float32Array.from(accumulator);
  const loss = events.reduce((sum, event) => sum + event.loss * (event.sampleCount / total), 0);
  return { reduced, loss };
}
