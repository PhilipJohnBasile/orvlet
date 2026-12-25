/**
 * The Orvlet Engine's speaker diarization and voiceprint routes
 * (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Engine API"): the diarization model's
 * state, the user's Download action, cancellation and removal; diarizing or transcribing a recording
 * with speakers; and listing, saving, renaming and deleting voiceprints. Every answer is validated.
 * Nothing here downloads, retries or keeps a copy of the audio or the results.
 */
import {
  ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES,
  ORVLET_ENGINE_TRANSCRIPTION_MODEL,
} from "@orvlet/shared/orvlet-engine";
import {
  saveVoiceprintRequestSchema,
  renameVoiceprintRequestSchema,
  speakerDiarizationStatusWireSchema,
  speakerDiarizationWireSchema,
  speakerTranscriptionWireSchema,
  toSavedVoiceprints,
  toSpeakerDiarizationStatus,
  toSpeakerIdentification,
  toSpeakerTranscription,
  voiceprintListWireSchema,
  voiceprintWireResponseSchema,
  type SavedVoiceprints,
  type SaveVoiceprintRequest,
  type SpeakerDiarizationStatus,
  type SpeakerIdentification,
  type SpeakerIdentificationProgress,
  type SpeakerTranscriptSegment,
} from "@orvlet/shared/speaker-identification";
import { z } from "zod";

type SpeakerCall = (
  path: string,
  init: { method?: string; body?: string | FormData; contentType?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<Response>;

/** State changes answer at once; the download itself runs in the engine. */
const CONTROL_TIMEOUT_MS = 30_000;

export interface OrvletEngineSpeakerRecording {
  /** The recording's bytes (WAV, MP3, M4A, AIFF, FLAC or CAF), at most 25 MiB and ten minutes. */
  readonly audio: Uint8Array;
  /** A file name whose extension names the format. Shown back to the user; never a path. */
  readonly fileName: string;
  /** An exact speaker count, 1–20. */
  readonly speakers?: number;
  readonly signal?: AbortSignal;
}

export interface OrvletEngineSpeakerTranscriptionRequest extends OrvletEngineSpeakerRecording {
  /** A BCP-47 tag; absent means the Mac's current locale or Whisper's detection. */
  readonly language?: string;
  /** A user-chosen CTranslate2 Whisper checkpoint folder; absent means on-device recognition. */
  readonly whisperModelPath?: string;
}

export interface OrvletEngineSpeakerCalls {
  /** The diarization model's state. Starts the engine. */
  speakerDiarizationStatus(options?: { signal?: AbortSignal }): Promise<SpeakerDiarizationStatus>;
  /** Starts the diarization model download: only for the user's Download action. */
  installSpeakerDiarization(): Promise<SpeakerDiarizationStatus>;
  cancelSpeakerDiarizationInstall(): Promise<SpeakerDiarizationStatus>;
  /** Deletes the model; voiceprints are kept. */
  removeSpeakerDiarization(): Promise<SpeakerDiarizationStatus>;
  /** Speaker turns, overlap and suggested identities of one recording. */
  diarize(request: OrvletEngineSpeakerRecording, onProgress?: (progress: SpeakerIdentificationProgress) => void): Promise<SpeakerIdentification>;
  /** The same plus a transcript whose segments carry speakers (`diarize=true`). */
  transcribeWithSpeakers(
    request: OrvletEngineSpeakerTranscriptionRequest,
    onProgress?: (progress: SpeakerIdentificationProgress) => void,
  ): Promise<SpeakerIdentification>;
  listVoiceprints(options?: { signal?: AbortSignal }): Promise<SavedVoiceprints>;
  /** Saves a detected speaker; needs the user's confirmation that the named person agreed. */
  saveVoiceprint(request: SaveVoiceprintRequest): Promise<SavedVoiceprints>;
  renameVoiceprint(id: string, name: string): Promise<SavedVoiceprints>;
  deleteVoiceprint(id: string): Promise<SavedVoiceprints>;
  deleteAllVoiceprints(): Promise<SavedVoiceprints>;
}

/** Splits a server-sent event stream into `{event, data}` frames (row 2633). */
async function* eventFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length > 0) yield { event, data: data.join("\n") };
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

export function createSpeakerCalls(call: SpeakerCall, fail: (message: string) => Error): OrvletEngineSpeakerCalls {
  const read = async <T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> => {
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw fail(`The Orvlet Engine returned ${what} Orvlet cannot read.`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw fail(`The Orvlet Engine returned ${what} Orvlet cannot read.`);
    return parsed.data;
  };
  const status = async (path: string, method: string, signal?: AbortSignal) =>
    toSpeakerDiarizationStatus(
      await read(
        await call(path, { method, timeoutMs: CONTROL_TIMEOUT_MS, ...(signal ? { signal } : {}) }),
        speakerDiarizationStatusWireSchema,
        "a speaker diarization state",
      ),
    );
  const list = async (signal?: AbortSignal) =>
    toSavedVoiceprints(
      await read(
        await call("/audio/voiceprints", { timeoutMs: CONTROL_TIMEOUT_MS, ...(signal ? { signal } : {}) }),
        voiceprintListWireSchema,
        "a voiceprint list",
      ),
    );
  const recordingForm = (request: OrvletEngineSpeakerRecording): FormData => {
    if (request.audio.byteLength === 0 || request.audio.byteLength > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) {
      throw fail("Speaker identification accepts recordings up to 25 MiB.");
    }
    if (request.speakers !== undefined && (!Number.isInteger(request.speakers) || request.speakers < 1 || request.speakers > 20)) {
      throw fail("The number of speakers must be a whole number from 1 to 20.");
    }
    const form = new FormData();
    if (request.speakers !== undefined) form.append("speakers", String(request.speakers));
    return form;
  };
  const appendFile = (form: FormData, request: OrvletEngineSpeakerRecording) => {
    // A copy into a plain ArrayBuffer: Blob parts must not be views of a shared buffer.
    form.append("file", new Blob([request.audio.slice()]), request.fileName);
  };
  const json = (value: unknown) => ({ contentType: "application/json", body: JSON.stringify(value) });
  /** Speaker rows of a `transcript.diarization`/`diarization.speaker` event, without suggestions. */
  const speakersOfTurns = (turns: ReadonlyArray<{ start: number; end: number; speaker: string }>): SpeakerIdentificationProgress => {
    const bySpeaker = new Map<string, { speakingSeconds: number; turnCount: number }>();
    for (const turn of turns) {
      const entry = bySpeaker.get(turn.speaker) ?? { speakingSeconds: 0, turnCount: 0 };
      entry.speakingSeconds += Math.max(0, turn.end - turn.start);
      entry.turnCount += 1;
      bySpeaker.set(turn.speaker, entry);
    }
    return {
      type: "speakers",
      speakers: [...bySpeaker].map(([id, entry]) => ({ id, speakingSeconds: entry.speakingSeconds, turnCount: entry.turnCount, suggestion: null })),
    };
  };
  return {
    speakerDiarizationStatus: (options) => status("/audio/speaker-diarization", "GET", options?.signal),
    installSpeakerDiarization: () => status("/audio/speaker-diarization/install", "POST"),
    cancelSpeakerDiarizationInstall: () => status("/audio/speaker-diarization/cancel", "POST"),
    removeSpeakerDiarization: () => status("/audio/speaker-diarization", "DELETE"),
    async diarize(request, onProgress) {
      const form = recordingForm(request);
      form.append("response_format", "json");
      appendFile(form, request);
      if (!onProgress) {
        const response = await call("/audio/diarizations", { method: "POST", body: form, ...(request.signal ? { signal: request.signal } : {}) });
        return toSpeakerIdentification(await read(response, speakerDiarizationWireSchema, "a diarization"), request.fileName);
      }
      // Row 2633: the streamed form reports each speaker's talk time and turn count, then the report.
      form.append("stream", "true");
      const response = await call("/audio/diarizations", { method: "POST", body: form, ...(request.signal ? { signal: request.signal } : {}) });
      if (!response.ok || !response.body) {
        await read(response, speakerDiarizationWireSchema, "a diarization");
        throw fail("The Orvlet Engine did not stream the diarization.");
      }
      const speakerEvent = z
        .object({ speaker: z.object({ id: z.string(), speaking_seconds: z.number(), turn_count: z.number().optional() }).passthrough() })
        .passthrough();
      const reportEvent = z.object({ response: z.unknown() }).passthrough();
      const speakers: Array<{ id: string; speakingSeconds: number; turnCount?: number; suggestion: null }> = [];
      for await (const frame of eventFrames(response.body)) {
        if (frame.event === "diarization.speaker") {
          const parsed = speakerEvent.safeParse(parseData(frame.data));
          if (!parsed.success) continue;
          speakers.push({
            id: parsed.data.speaker.id,
            speakingSeconds: parsed.data.speaker.speaking_seconds,
            ...(parsed.data.speaker.turn_count !== undefined ? { turnCount: parsed.data.speaker.turn_count } : {}),
            suggestion: null,
          });
          onProgress({ type: "speakers", speakers: [...speakers] });
        } else if (frame.event === "diarization.done") {
          const parsed = reportEvent.safeParse(parseData(frame.data));
          if (!parsed.success) throw fail("The Orvlet Engine streamed a diarization Orvlet cannot read.");
          const report = speakerDiarizationWireSchema.safeParse(parsed.data.response);
          if (!report.success) throw fail("The Orvlet Engine streamed a diarization Orvlet cannot read.");
          return toSpeakerIdentification(report.data, request.fileName);
        } else if (frame.event === "error") {
          throw fail("The Orvlet Engine could not diarize the recording.");
        }
      }
      throw fail("The Orvlet Engine ended the diarization stream before the report.");
    },
    async transcribeWithSpeakers(request, onProgress) {
      const form = recordingForm(request);
      form.append("model", request.whisperModelPath ?? ORVLET_ENGINE_TRANSCRIPTION_MODEL);
      form.append("response_format", "verbose_json");
      form.append("diarize", "true");
      if (request.language) form.append("language", request.language);
      appendFile(form, request);
      if (!onProgress) {
        const response = await call("/audio/transcriptions", { method: "POST", body: form, ...(request.signal ? { signal: request.signal } : {}) });
        return toSpeakerTranscription(await read(response, speakerTranscriptionWireSchema, "a transcript with speakers"), request.fileName);
      }
      form.append("stream", "true");
      const response = await call("/audio/transcriptions", { method: "POST", body: form, ...(request.signal ? { signal: request.signal } : {}) });
      if (!response.ok || !response.body) {
        await read(response, speakerTranscriptionWireSchema, "a transcript with speakers");
        throw fail("The Orvlet Engine did not stream the transcription.");
      }
      const turnEvent = z.object({ turns: z.array(z.object({ start: z.number(), end: z.number(), speaker: z.string() }).passthrough()) }).passthrough();
      const segmentEvent = z.object({ segment: z.object({ start: z.number().nullable(), end: z.number().nullable(), speaker: z.string().nullable(), text: z.string() }).passthrough() }).passthrough();
      const doneEvent = z.object({ response: z.unknown() }).passthrough();
      for await (const frame of eventFrames(response.body)) {
        if (frame.event === "transcript.diarization") {
          const parsed = turnEvent.safeParse(parseData(frame.data));
          if (parsed.success) onProgress(speakersOfTurns(parsed.data.turns));
        } else if (frame.event === "transcript.segment") {
          const parsed = segmentEvent.safeParse(parseData(frame.data));
          if (parsed.success) {
            const segment: SpeakerTranscriptSegment = {
              start: parsed.data.segment.start,
              end: parsed.data.segment.end,
              speaker: parsed.data.segment.speaker,
              text: parsed.data.segment.text,
            };
            onProgress({ type: "segment", segment });
          }
        } else if (frame.event === "transcript.text.done") {
          const parsed = doneEvent.safeParse(parseData(frame.data));
          if (!parsed.success) throw fail("The Orvlet Engine streamed a transcript Orvlet cannot read.");
          const transcript = speakerTranscriptionWireSchema.safeParse(parsed.data.response);
          if (!transcript.success) throw fail("The Orvlet Engine streamed a transcript Orvlet cannot read.");
          return toSpeakerTranscription(transcript.data, request.fileName);
        } else if (frame.event === "error") {
          throw fail("The Orvlet Engine could not transcribe the recording.");
        }
      }
      throw fail("The Orvlet Engine ended the transcript stream before the result.");
    },
    listVoiceprints: (options) => list(options?.signal),
    async saveVoiceprint(request) {
      const parsed = saveVoiceprintRequestSchema.safeParse(request);
      if (!parsed.success) throw fail(parsed.error.issues[0]?.message ?? "The voiceprint request is invalid.");
      const { diarizationId, speaker, name, consentPerson } = parsed.data;
      await read(
        await call("/audio/voiceprints", {
          method: "POST",
          timeoutMs: CONTROL_TIMEOUT_MS,
          ...json({ diarization_id: diarizationId, speaker, name, consent: true, consent_person: consentPerson }),
        }),
        voiceprintWireResponseSchema,
        "a voiceprint",
      );
      return list();
    },
    async renameVoiceprint(id, name) {
      const parsed = renameVoiceprintRequestSchema.safeParse({ id, name });
      if (!parsed.success) throw fail("Give the voiceprint a name of 1–120 characters.");
      await read(
        await call(`/audio/voiceprints/${parsed.data.id}`, { method: "POST", timeoutMs: CONTROL_TIMEOUT_MS, ...json({ name: parsed.data.name }) }),
        voiceprintWireResponseSchema,
        "a voiceprint",
      );
      return list();
    },
    async deleteVoiceprint(id) {
      const parsed = renameVoiceprintRequestSchema.shape.id.safeParse(id);
      if (!parsed.success) throw fail("Unknown voiceprint.");
      await call(`/audio/voiceprints/${parsed.data}`, { method: "DELETE", timeoutMs: CONTROL_TIMEOUT_MS });
      return list();
    },
    async deleteAllVoiceprints() {
      await call("/audio/voiceprints", { method: "DELETE", timeoutMs: CONTROL_TIMEOUT_MS });
      return list();
    },
  };
}
