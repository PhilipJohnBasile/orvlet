import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  encodePcm16Wav,
  parsePcm16Wav,
  validateDubbingProject,
  buildSrt,
  nextFitSpeed,
  type DubbingProject,
} from "@orvlet/shared/dubbing-project";
import {
  DubbingProjectError,
  renderDubbingProject,
  type DubbingRenderCache,
  type DubbingSynthesisRequest,
} from "../src/dubbing/dubbingService.js";

const RATE = 24_000;
const DURATION_MS = 6_000;

function tone(frequency: number, ms: number, amplitude = 0.3, rate = RATE): Float32Array {
  const out = new Float32Array(Math.round((ms / 1000) * rate));
  for (let index = 0; index < out.length; index += 1) {
    out[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / rate);
  }
  return out;
}

/** A fake voice: a tone whose duration is proportional to characters and inversely to speed. */
function fakeSynthesis(calls: DubbingSynthesisRequest[]) {
  return async (request: DubbingSynthesisRequest) => {
    calls.push(request);
    const base = request.text.length * 60;
    const ms = base / request.speed;
    const lead = new Float32Array(Math.round(0.05 * RATE));
    const body = tone(request.voiceId === "voice-b" ? 300 : 500, ms, 0.4);
    const samples = new Float32Array(lead.length + body.length + lead.length);
    samples.set(body, lead.length);
    return encodePcm16Wav({ sampleRate: RATE, channels: [samples] });
  };
}

function background(): Uint8Array {
  const left = tone(110, DURATION_MS, 0.2);
  const right = tone(165, DURATION_MS, 0.2);
  return encodePcm16Wav({ sampleRate: RATE, channels: [left, right] });
}

function project(overrides: Partial<DubbingProject> = {}): DubbingProject {
  return {
    version: 1,
    id: "demo",
    title: "Demo",
    createdAt: "2026-10-13T10:00:00.000Z",
    source: { fileName: "clip.wav", durationMs: DURATION_MS, sampleRate: RATE, rightsStatement: "I own this recording." },
    targetLanguage: "es",
    speakers: [
      { id: "a", label: "Ana", voice: { kind: "system", voiceId: "voice-a" } },
      { id: "b", label: "Ben", voice: { kind: "system", voiceId: "voice-b" } },
    ],
    segments: [
      { id: "s1", speakerId: "a", startMs: 500, endMs: 2500, text: "Hola, buenos dias" },
      { id: "s2", speakerId: "b", startMs: 2800, endMs: 3600, text: "Una frase algo larga" },
    ],
    background: { mode: "stem", duckDb: 18, fadeMs: 40 },
    ...overrides,
  };
}

describe("validateDubbingProject", () => {
  it("accepts a consistent project", () => {
    assert.deepEqual(validateDubbingProject(project()).issues, []);
  });
  it("refuses a cloned voice without consent", () => {
    const value = project({
      speakers: [{ id: "a", label: "Ana", voice: { kind: "cloned", referenceFile: "ana.wav" } }],
      segments: [{ id: "s1", speakerId: "a", startMs: 0, endMs: 1000, text: "Hola" }],
    });
    assert.equal(validateDubbingProject(value).issues[0]?.code, "consent_required");
  });
  it("reports unknown speakers, bad spans, clip overruns and same-speaker overlap", () => {
    const value = project({
      segments: [
        { id: "s1", speakerId: "zzz", startMs: 0, endMs: 1000, text: "x" },
        { id: "s2", speakerId: "a", startMs: 2000, endMs: 1000, text: "x" },
        { id: "s3", speakerId: "a", startMs: 5000, endMs: 7000, text: "x" },
        { id: "s4", speakerId: "a", startMs: 100, endMs: 1500, text: "x" },
        { id: "s5", speakerId: "a", startMs: 1000, endMs: 1800, text: "x" },
      ],
    });
    const codes = validateDubbingProject(value).issues.map((issue) => issue.code).sort();
    assert.deepEqual(codes, ["bad_span", "outside_clip", "same_speaker_overlap", "unknown_speaker"]);
  });
  it("allows cross-talk between different speakers", () => {
    const value = project({
      segments: [
        { id: "s1", speakerId: "a", startMs: 0, endMs: 2000, text: "x" },
        { id: "s2", speakerId: "b", startMs: 1000, endMs: 3000, text: "y" },
      ],
    });
    assert.deepEqual(validateDubbingProject(value).issues, []);
  });
  it("refuses emotion on an Apple voice", () => {
    const value = project({
      segments: [{ id: "s1", speakerId: "a", startMs: 0, endMs: 2000, text: "x", emotion: "happy" }],
    });
    assert.equal(validateDubbingProject(value).issues[0]?.code, "control_unavailable");
  });
});

describe("nextFitSpeed", () => {
  it("returns nothing when the render fits and caps at 1.6x", () => {
    assert.equal(nextFitSpeed({ slotMs: 1000, measuredMs: 1020, currentSpeed: 1, baseSpeed: 1 }), undefined);
    const faster = nextFitSpeed({ slotMs: 1000, measuredMs: 3000, currentSpeed: 1, baseSpeed: 1 });
    assert.equal(faster, 1.6);
    assert.equal(nextFitSpeed({ slotMs: 1000, measuredMs: 3000, currentSpeed: 1.6, baseSpeed: 1 }), undefined);
  });
});

describe("renderDubbingProject", () => {
  it("fits, mixes over the stem exactly, and reports measured timing", async () => {
    const calls: DubbingSynthesisRequest[] = [];
    const source = background();
    const result = await renderDubbingProject({
      project: project(),
      source,
      stem: source,
      synthesize: fakeSynthesis(calls),
    });
    const [s1, s2] = result.rendered;
    assert.equal(s1?.fit, "natural");
    assert.ok(s1!.actualEndMs <= 2500 + 30);
    assert.equal(s2?.fit, "sped_up");
    assert.ok(s2!.speed > 1 && s2!.speed <= 1.6);
    assert.equal(result.mix.backgroundMaxDiffOutsideSpeech, 0);
    assert.equal(result.mix.mode, "stem");
    const mix = parsePcm16Wav(result.mixWav);
    assert.equal(mix.channels.length, 2);
    assert.equal(mix.channels[0]!.length, parsePcm16Wav(source).channels[0]!.length);
    assert.ok(result.mix.peak <= 0.995);
    assert.match(buildSrt(result.project, result.rendered), /Ana: Hola, buenos dias/u);
  });
  it("reports overflow when even the fastest allowed speed does not fit", async () => {
    const result = await renderDubbingProject({
      project: project({
        segments: [{ id: "s1", speakerId: "a", startMs: 0, endMs: 400, text: "Una frase muy muy larga para este espacio" }],
      }),
      source: background(),
      stem: background(),
      synthesize: fakeSynthesis([]),
    });
    assert.equal(result.rendered[0]?.fit, "overflow");
    assert.ok(result.rendered[0]!.overflowMs > 0);
    assert.equal(result.rendered[0]!.speed, 1.6);
  });
  it("ducks the original only inside speech and leaves the rest untouched", async () => {
    const result = await renderDubbingProject({
      project: project({ background: { mode: "duck", duckDb: 20, fadeMs: 40 } }),
      source: background(),
      synthesize: fakeSynthesis([]),
    });
    assert.equal(result.mix.backgroundMaxDiffOutsideSpeech, 0);
    assert.ok(result.mix.backgroundAttenuationInsideDb! > 15, String(result.mix.backgroundAttenuationInsideDb));
    assert.equal(result.mix.duckSpans.length, 2);
  });
  it("re-renders only the edited segment from the cache", async () => {
    const cache: DubbingRenderCache = new Map();
    const calls: DubbingSynthesisRequest[] = [];
    const source = background();
    const first = await renderDubbingProject({ project: project(), source, stem: source, synthesize: fakeSynthesis(calls), cache });
    assert.deepEqual(first.reusedSegmentIds, []);
    const edited = project();
    edited.segments[0] = { ...edited.segments[0]!, text: "Hola a todos" };
    const before = calls.length;
    const second = await renderDubbingProject({ project: edited, source, stem: source, synthesize: fakeSynthesis(calls), cache });
    assert.deepEqual(second.synthesizedSegmentIds, ["s1"]);
    assert.deepEqual(second.reusedSegmentIds, ["s2"]);
    assert.ok(calls.length - before >= 1);
  });
  it("refuses cloned voices at render and mismatched media before synthesizing", async () => {
    const calls: DubbingSynthesisRequest[] = [];
    const consent = { subject: "Ana", statement: "Ana agreed to this voice.", confirmedAt: "2026-10-13T10:00:00.000Z" };
    await assert.rejects(
      renderDubbingProject({
        project: project({
          speakers: [{ id: "a", label: "Ana", voice: { kind: "cloned", referenceFile: "a.wav" }, consent }],
          segments: [{ id: "s1", speakerId: "a", startMs: 0, endMs: 1000, text: "Hola" }],
        }),
        source: background(),
        stem: background(),
        synthesize: fakeSynthesis(calls),
      }),
      (error: unknown) => error instanceof DubbingProjectError && error.issues[0]?.code === "control_unavailable",
    );
    await assert.rejects(
      renderDubbingProject({ project: project(), source: background(), synthesize: fakeSynthesis(calls) }),
      (error: unknown) => error instanceof DubbingProjectError && error.issues[0]?.code === "stem_mismatch",
    );
    assert.equal(calls.length, 0);
  });
  it("stops on cancellation before the next segment", async () => {
    const controller = new AbortController();
    const calls: DubbingSynthesisRequest[] = [];
    const synth = fakeSynthesis(calls);
    await assert.rejects(
      renderDubbingProject({
        project: project(),
        source: background(),
        stem: background(),
        signal: controller.signal,
        synthesize: async (request) => {
          controller.abort();
          return synth(request);
        },
      }),
      { name: "AbortError" },
    );
    assert.equal(calls.length, 1);
  });
});
