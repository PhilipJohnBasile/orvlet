// Run with: pnpm exec tsx --test tests/transcription-timings.row2647.test.ts
// Row 2647 (specs/transcription-timings-subtitles-row2647.md): the service request/validation for word
// timings, subtitle files and speaker labels.
import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineMediaService } from "../packages/services/src/model-provider/orvletEngineMedia.ts";
import { validSubtitleFile } from "../packages/services/src/model-provider/orvletEngineTimedTranscription.ts";

const audio = new Uint8Array([1, 2, 3]);

function service(reply: (form: FormData) => Response) {
  const forms: FormData[] = [];
  const media = createOrvletEngineMediaService({
    endpoint: async () => ({ baseUrl: "http://127.0.0.1:1234/v1", token: "t" }),
    fetch: (async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      forms.push(form);
      return reply(form);
    }) as unknown as typeof fetch,
  });
  return { media, forms };
}

const SRT = "1\n00:00:00,000 --> 00:00:01,100\nHello world.\n";
const VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:01.100\nHello world.\n";

test("subtitle validator accepts well-formed SRT/WebVTT and rejects broken cues", () => {
  assert.ok(validSubtitleFile(SRT, "srt"));
  assert.ok(validSubtitleFile(VTT, "vtt"));
  assert.ok(validSubtitleFile(`${SRT}\n2\n00:00:01,500 --> 00:00:02,000\nAgain\n`, "srt"));
  assert.ok(!validSubtitleFile(SRT, "vtt"), "WebVTT needs its header");
  assert.ok(!validSubtitleFile("", "srt"));
  assert.ok(!validSubtitleFile("1\n00:00:01,000 --> 00:00:00,500\nBackwards\n", "srt"));
  assert.ok(!validSubtitleFile("1\n00:00:02,000 --> 00:00:03,000\nA\n\n2\n00:00:01,000 --> 00:00:01,500\nB\n", "srt"), "cues stay in time order");
  assert.ok(!validSubtitleFile("1\n00:00:00,000 --> 00:00:01,000\nno trailing newline", "srt"));
});

test("words: asks for word and segment granularities and validates the answer", async () => {
  const { media, forms } = service(() =>
    Response.json({
      text: "Hello world.",
      duration: 1.5,
      language: "en-US",
      words: [
        { word: "Hello", start: 0, end: 0.4 },
        { word: "world.", start: null, end: null },
      ],
      segments: [{ id: 0, start: 0, end: 1.1, text: "Hello world." }],
    }));
  const result = await media.transcribeTimed({ audio, fileName: "a.wav", format: "words", language: "en-US" });
  assert.equal(result.format, "words");
  assert.equal(result.format === "words" && result.transcript.words[1]?.start, null);
  assert.equal(result.format === "words" && result.transcript.speakerSegments, undefined);
  const form = forms[0]!;
  assert.equal(form.get("response_format"), "verbose_json");
  assert.deepEqual(form.getAll("timestamp_granularities[]"), ["word", "segment"]);
  assert.equal(form.get("language"), "en-US");
  assert.equal(form.get("diarize"), null);
});

test("speakers: diarize and a 1-8 count are sent; segments and word speakers come back; more than 8 is refused", async () => {
  const { media, forms } = service(() =>
    Response.json({
      text: "Hi there",
      duration: 2,
      language: "en",
      words: [
        { word: "Hi", start: 0, end: 0.3, speaker: "speaker_0" },
        { word: "there", start: 0.4, end: 0.9, speaker: "speaker_1" },
      ],
      segments: [
        { start: 0, end: 0.3, speaker: "speaker_0", text: "Hi" },
        { start: 0.4, end: 0.9, speaker: "speaker_1", text: "there" },
      ],
      speaker_assignment: "word_timings",
    }));
  const result = await media.transcribeTimed({ audio, fileName: "a.wav", format: "words", speakers: 2, whisperModelPath: "/models/w" });
  assert.equal(forms[0]!.get("diarize"), "true");
  assert.equal(forms[0]!.get("speakers"), "2");
  assert.equal(forms[0]!.get("model"), "/models/w");
  assert.equal(result.format === "words" && result.transcript.words[1]?.speaker, "speaker_1");
  assert.equal(result.format === "words" && result.transcript.speakerSegments?.length, 2);
  await assert.rejects(media.transcribeTimed({ audio, fileName: "a.wav", format: "words", speakers: 9 }), /1–8 speakers/);
  await assert.rejects(media.transcribeTimed({ audio, fileName: "a.wav", format: "words", speakers: 0 }), /1–8 speakers/);
});

test("subtitle formats: the format is sent and the file is checked", async () => {
  const srt = service(() => new Response(SRT, { headers: { "content-type": "application/x-subrip" } }));
  const result = await srt.media.transcribeTimed({ audio, fileName: "a.wav", format: "srt" });
  assert.deepEqual(result, { format: "srt", text: SRT });
  assert.equal(srt.forms[0]!.get("response_format"), "srt");
  assert.equal(srt.forms[0]!.get("timestamp_granularities[]"), null);
  const vtt = service(() => new Response(VTT));
  assert.deepEqual(await vtt.media.transcribeTimed({ audio, fileName: "a.wav", format: "vtt" }), { format: "vtt", text: VTT });
  const bad = service(() => new Response("not a subtitle file\n"));
  await assert.rejects(bad.media.transcribeTimed({ audio, fileName: "a.wav", format: "srt" }), /subtitle file Orvlet cannot read/);
});

test("invalid answers and oversize audio are refused", async () => {
  const notJson = service(() => new Response("oops"));
  await assert.rejects(notJson.media.transcribeTimed({ audio, fileName: "a.wav", format: "words" }), /transcript Orvlet cannot read/);
  const halfTimed = service(() =>
    Response.json({ text: "x", duration: 1, language: "en", words: [{ word: "x", start: 0.5, end: null }] }));
  await assert.rejects(halfTimed.media.transcribeTimed({ audio, fileName: "a.wav", format: "words" }), /transcript Orvlet cannot read/);
  const backwards = service(() =>
    Response.json({ text: "x", duration: 1, language: "en", words: [{ word: "x", start: 0.9, end: 0.1 }] }));
  await assert.rejects(backwards.media.transcribeTimed({ audio, fileName: "a.wav", format: "words" }), /transcript Orvlet cannot read/);
  await assert.rejects(
    notJson.media.transcribeTimed({ audio: new Uint8Array(0), fileName: "a.wav", format: "words" }),
    /up to 25 MiB/,
  );
  const engineError = service(() => Response.json({ error: { message: "Subtitles need a measured time for every word.", code: "invalid_input" } }, { status: 400 }));
  await assert.rejects(engineError.media.transcribeTimed({ audio, fileName: "a.wav", format: "srt" }), /measured time for every word/);
});
