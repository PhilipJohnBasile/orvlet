/**
 * The reversible edit list (specs/audio-editing-and-separation.md, "Edit list"). Operations are
 * applied in order to an immutable source; times are seconds on the timeline as it stands after
 * the previous active operations. Rendering never touches the source.
 */
import { z } from "zod";
import type { PcmAudio } from "./wav.js";

const seconds = z.number().finite().min(0).max(86_400);

export const editOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cut"), start: seconds, end: seconds, declickMs: z.number().min(0).max(50).default(2) }),
  z.object({ kind: z.literal("silence"), start: seconds, end: seconds }),
  z.object({ kind: z.literal("fade-in"), start: seconds, duration: seconds, curve: z.enum(["linear", "cosine"]).default("cosine") }),
  z.object({ kind: z.literal("fade-out"), start: seconds, duration: seconds, curve: z.enum(["linear", "cosine"]).default("cosine") }),
  z.object({ kind: z.literal("gain"), start: seconds, end: seconds, db: z.number().finite().min(-96).max(48) }),
]);
export type EditOperation = z.infer<typeof editOperationSchema>;

export class EditError extends Error {}

function frameOf(time: number, rate: number): number {
  return Math.round(time * rate);
}

/** Duration in frames of the timeline after applying operations (validates ranges against it). */
export function timelineFramesAfter(frames: number, rate: number, operations: readonly EditOperation[]): number {
  let current = frames;
  for (const operation of operations) {
    current = checkedStep(current, rate, operation);
  }
  return current;
}

function checkedStep(current: number, rate: number, operation: EditOperation): number {
  const label = `${operation.kind} (timeline is ${(current / rate).toFixed(3)} s)`;
  if (operation.kind === "fade-in" || operation.kind === "fade-out") {
    const start = frameOf(operation.start, rate);
    const length = frameOf(operation.duration, rate);
    if (length < 1) throw new EditError(`${label}: the fade duration must be at least one sample.`);
    if (start + length > current) throw new EditError(`${label}: the fade extends past the end of the timeline.`);
    return current;
  }
  const start = frameOf(operation.start, rate);
  const end = frameOf(operation.end, rate);
  if (end <= start) throw new EditError(`${label}: end must be after start.`);
  if (end > current) throw new EditError(`${label}: the range ends past the end of the timeline.`);
  return operation.kind === "cut" ? current - (end - start) : current;
}

function fadeShape(position: number, curve: "linear" | "cosine"): number {
  return curve === "linear" ? position : 0.5 - 0.5 * Math.cos(Math.PI * position);
}

function applyOne(channels: Float32Array[], rate: number, operation: EditOperation): Float32Array[] {
  const current = channels[0]?.length ?? 0;
  checkedStep(current, rate, operation);
  if (operation.kind === "cut") {
    const start = frameOf(operation.start, rate);
    const end = frameOf(operation.end, rate);
    const declick = Math.min(frameOf(operation.declickMs / 1000, rate), start, current - end);
    return channels.map((channel) => {
      const out = new Float32Array(current - (end - start));
      out.set(channel.subarray(0, start), 0);
      out.set(channel.subarray(end), start);
      for (let i = 0; i < declick; i += 1) {
        const g = fadeShape((declick - i) / (declick + 1), "cosine");
        const before = start - declick + i;
        out[before] = (out[before] as number) * g;
        out[start + i] = (out[start + i] as number) * fadeShape((i + 1) / (declick + 1), "cosine");
      }
      return out;
    });
  }
  const copy = channels.map((channel) => channel.slice());
  if (operation.kind === "silence") {
    for (const channel of copy) channel.fill(0, frameOf(operation.start, rate), frameOf(operation.end, rate));
  } else if (operation.kind === "gain") {
    const factor = 10 ** (operation.db / 20);
    const start = frameOf(operation.start, rate);
    const end = frameOf(operation.end, rate);
    for (const channel of copy) for (let i = start; i < end; i += 1) channel[i] = (channel[i] as number) * factor;
  } else {
    const start = frameOf(operation.start, rate);
    const length = frameOf(operation.duration, rate);
    for (const channel of copy) {
      for (let i = 0; i < length; i += 1) {
        const position = (i + 0.5) / length;
        const g = fadeShape(operation.kind === "fade-in" ? position : 1 - position, operation.curve);
        channel[start + i] = (channel[start + i] as number) * g;
      }
    }
  }
  return copy;
}

export function renderEditList(source: PcmAudio, operations: readonly EditOperation[]): PcmAudio {
  let channels = source.channels;
  for (const operation of operations) channels = applyOne(channels, source.sampleRate, operation);
  return { sampleRate: source.sampleRate, channels: channels === source.channels ? channels.map((c) => c.slice()) : channels };
}
