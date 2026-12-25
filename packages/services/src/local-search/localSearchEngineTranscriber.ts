// The Local Host's speech port for local file search (specs/local-file-search.md, "Audio and video
// moments", row 1979): a video or podcast is converted to 16 kHz mono WAV by the user's own
// ffmpeg or macOS afconvert, transcribed by local Whisper through this Mac's Orvlet Engine with the
// Whisper folder the user chose under Local routes, and aligned to the same audio so every span is
// model-measured. Nothing is downloaded or uploaded; with no engine or no Whisper folder the port
// reports "unavailable" and the file is indexed by name and frames only.
import { ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import { prepareCaptionMedia, type CaptionIntakeTools } from "../captions/captionMediaIntake.js";
import { createEngineCaptionTranscriber } from "../captions/timedCaptionRoutes.js";
import { LocalSearchTranscribeUnavailableError, type LocalSearchTranscribePort } from "./localMediaTranscripts.js";

export function createLocalSearchEngineTranscriber(options: {
  /** This Mac's Orvlet Engine, or undefined when this Host has none. */
  media: () => Pick<OrvletEngineMediaService, "transcribe" | "alignTranscript"> | undefined;
  /** The user's Whisper folder from Local routes, or undefined when none is chosen. */
  whisperModelPath: () => Promise<string | undefined>;
  intakeTools?: () => Promise<CaptionIntakeTools>;
}): LocalSearchTranscribePort {
  return async (path, signal) => {
    const media = options.media();
    if (!media) throw new LocalSearchTranscribeUnavailableError("The Orvlet Engine is not available on this host.");
    const whisper = (await options.whisperModelPath())?.trim();
    if (!whisper) {
      throw new LocalSearchTranscribeUnavailableError("No Whisper folder is chosen. Choose one in Audio studio, Local routes, to search speech.");
    }
    const intake = await prepareCaptionMedia(path, {
      ...(options.intakeTools ? { tools: await options.intakeTools() } : {}),
      ...(signal ? { signal } : {}),
    });
    if (intake.wav.byteLength > ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES) {
      throw new Error("The speech is longer than the engine transcribes at once (about 13 minutes); it is searchable by name and frames only.");
    }
    const transcribe = createEngineCaptionTranscriber({ media, whisperModelPath: whisper, fileName: "media.wav" });
    const segments = await transcribe({ wav: intake.wav, sourceLanguage: "", ...(signal ? { signal } : {}) });
    return { segments: segments.map((segment) => ({ s: segment.startMs / 1_000, e: segment.endMs / 1_000, text: segment.text })) };
  };
}
