import { randomUUID } from "node:crypto";
import { z } from "zod";
import { meetingCaptureStartSchema, meetingCaptureRequestSchema, type MeetingCaptureRead } from "@orvlet/shared/meetings";
import type { VoiceHelperClient } from "@orvlet/shared/node/voice-helper-client";

const audioReplySchema = z.object({
  active: z.boolean(), warning: z.string().max(2000),
  chunks: z.array(z.object({ source: z.enum(["microphone", "system"]), offsetSeconds: z.number().min(0).max(14_500), audio: z.string().max(5_200_000) }).strict()).max(2),
}).strict();

export function createMeetingsCaptureController(ports: {
  createHelper: () => Promise<{ helper: VoiceHelperClient; testAudioFile?: string; inputDevice?: string }>;
  transcribe: (audio: Uint8Array, signal: AbortSignal) => Promise<string>;
  onStateChange?: () => void;
}) {
  let lease: { id: string; owner: number; helper: VoiceHelperClient; abort: AbortController; final?: MeetingCaptureRead; reason?: string; stoppedAudio?: Promise<z.infer<typeof audioReplySchema>> } | null = null;
  let starting = false;
  let pendingStart: { owner: number; cancelled: boolean; helper?: VoiceHelperClient } | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  const notify = () => ports.onStateChange?.();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };
  async function collect(current: NonNullable<typeof lease>, stop: boolean): Promise<MeetingCaptureRead> {
    if (current.final) return current.final;
    const segments: MeetingCaptureRead["segments"] = [];
    try {
      const reply = stop && current.stoppedAudio ? await current.stoppedAudio : audioReplySchema.parse(await current.helper.request(stop ? "meetingStop" : "meetingRead", { captureId: current.id, ...(current.reason ? { reason: current.reason } : {}) }));
      for (const chunk of reply.chunks) {
        const audio = Buffer.from(chunk.audio, "base64");
        if (audio.length < 44 || audio.subarray(0, 4).toString() !== "RIFF") throw new Error("The meeting audio was invalid.");
        const text = await ports.transcribe(audio, AbortSignal.any([current.abort.signal, AbortSignal.timeout(90_000)]));
        if (lease !== current || current.abort.signal.aborted) throw new Error("Recording ended before transcription finished.");
        if (text.trim()) segments.push({ id: randomUUID(), source: chunk.source, offsetSeconds: chunk.offsetSeconds, text: text.slice(0, 100_000) });
      }
      const result = { active: reply.active, segments, warning: reply.warning };
      if (!reply.active) { current.final = result; await current.helper.terminate(); notify(); }
      return result;
    } catch {
      await current.helper.terminate();
      current.final = { active: false, segments, warning: "Recording stopped because audio capture or local transcription failed. The transcript is incomplete. Check Voice settings and microphone permissions before starting a new meeting." };
      notify();
      return current.final;
    }
  }
  const stopHardware = (current: NonNullable<typeof lease>) => {
    if (current.final || current.stoppedAudio) return;
    current.stoppedAudio = current.helper.request("meetingStop", { captureId: current.id, ...(current.reason ? { reason: current.reason } : {}) }).then((reply) => audioReplySchema.parse(reply));
    // A pending transcription must not delay the physical stop. collect observes any failure.
    void current.stoppedAudio.catch(() => undefined);
  };
  return {
    isActive: () => starting || Boolean(lease && !lease.final),
    async start(owner: number, raw: unknown) {
      const params = meetingCaptureStartSchema.parse(raw);
      if (starting || lease) throw new Error("A meeting is already recording in another window. Stop it before starting a new one.");
      starting = true;
      notify();
      const pending = { owner, cancelled: false, helper: undefined as VoiceHelperClient | undefined };
      pendingStart = pending;
      let helper: VoiceHelperClient | undefined;
      try {
        const created = await ports.createHelper();
        helper = created.helper;
        pending.helper = helper;
        if (pending.cancelled) throw new Error("The meeting window closed.");
        if (!created.testAudioFile) await helper.request("requestPermission", { kind: "microphone" });
        if (pending.cancelled) throw new Error("The meeting window closed.");
        const id = randomUUID();
        await helper.request("meetingStart", { captureId: id, includeSystemAudio: params.includeSystemAudio, ...(created.testAudioFile ? { testAudioFile: created.testAudioFile } : {}), ...(created.inputDevice ? { inputDevice: created.inputDevice } : {}) });
        if (pending.cancelled) throw new Error("The meeting window closed.");
        lease = { id, owner, helper, abort: new AbortController() };
        notify();
        return { captureId: id };
      } catch (error) {
        await helper?.terminate();
        throw error;
      } finally { starting = false; if (pendingStart === pending) pendingStart = null; notify(); }
    },
    read(owner: number, raw: unknown) {
      const params = meetingCaptureRequestSchema.parse(raw);
      const admitted = lease;
      if (!admitted || admitted.id !== params.captureId || admitted.owner !== owner) return Promise.reject(new Error("This window does not own the meeting recording."));
      if (params.stop) stopHardware(admitted);
      return serial(async () => {
        const current = lease;
        if (!current || current.id !== params.captureId || current.owner !== owner) throw new Error("This window does not own the meeting recording.");
        const result = await collect(current, params.stop === true);
        if (!result.active && lease === current) { lease = null; notify(); }
        return result;
      });
    },
    interrupt(reason: string) {
      if (lease) { lease.reason = reason; stopHardware(lease); }
      return serial(async () => {
        if (!lease) return;
        lease.reason = reason;
        await collect(lease, true);
        notify();
      });
    },
    async ownerGone(owner?: number) {
      if (pendingStart && (owner === undefined || pendingStart.owner === owner)) {
        pendingStart.cancelled = true;
        await pendingStart.helper?.terminate();
      }
      const current = lease;
      if (!current || (owner !== undefined && current.owner !== owner)) return;
      lease = null;
      current.abort.abort();
      await current.helper.terminate();
      notify();
    },
  };
}
