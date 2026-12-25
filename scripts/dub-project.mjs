#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Timed multi-speaker dubbing with the bundled Orvlet Engine (specs/timed-dialogue-dubbing.md, row 1569).
//   node scripts/dub-project.mjs <project.json> --source <wav> [--stem <wav>] --out <dir> [--engine <bin>]
//   node scripts/dub-project.mjs --fixture --out <dir> [--engine <bin>]
// `--fixture` builds a synthetic two-speaker clip (the engine's own Apple voices over a generated
// background bed, no recording device and no third-party media), dubs it into Spanish in stem and duck
// mode, edits one segment and re-renders from the cache, and writes `acceptance.json`.
// The engine runs with an isolated HOME. Nothing is uploaded or downloaded; no microphone is opened.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const outDir = resolve(flag("--out") ?? "");
if (!flag("--out")) {
  console.error("Usage: dub-project.mjs <project.json> --source <wav> [--stem <wav>] --out <dir> | --fixture --out <dir>");
  process.exit(2);
}
const engineBin = resolve(
  flag("--engine") ?? process.env.ORVLET_ENGINE_BIN ?? join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine"),
);

const work = await mkdtemp(join(tmpdir(), "orvlet-dub-"));
await build({
  stdin: {
    contents: `export * from "@orvlet/services/dubbing-service"; export * from "@orvlet/services/dubbing-export"; export * from "@orvlet/shared/dubbing-project";`,
    resolveDir: join(root, "packages/shared"),
    loader: "ts",
  },
  alias: {
    "@orvlet/services/dubbing-service": join(root, "packages/services/src/dubbing/dubbingService.ts"),
    "@orvlet/services/dubbing-export": join(root, "packages/services/src/dubbing/dubbingExport.ts"),
    "@orvlet/shared/dubbing-project": join(root, "packages/shared/src/dubbing-project.ts"),
  },
  outfile: join(work, "dubbing.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  logLevel: "error",
});
const lib = await import(join(work, "dubbing.mjs"));

// ---- engine ---------------------------------------------------------------------------------------
const token = randomBytes(32).toString("hex");
let child;
let endpoint;
async function startEngine() {
  const home = join(work, "home");
  await mkdir(home, { recursive: true });
  child = spawn(engineBin, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: home } });
  child.stderr.on("data", () => {});
  const ready = new Promise((resolveReady, reject) => {
    let tail = "";
    const timer = setTimeout(() => reject(new Error("Engine ready timed out")), 60_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (;;) {
        const end = tail.indexOf("\n");
        if (end < 0) break;
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.type === "ready") {
            clearTimeout(timer);
            resolveReady(`http://127.0.0.1:${message.port}`);
          }
        } catch {}
      }
    });
    child.once("exit", (code) => reject(new Error(`Engine exited ${code}`)));
  });
  child.stdin.write(
    JSON.stringify({
      type: "hello",
      protocol: 1,
      token,
      options: { home, stateDirectory: join(home, "state"), idleUnloadSeconds: 0, promptReuse: true },
    }) + "\n",
  );
  endpoint = await ready;
}
function stopEngine() {
  if (child && child.exitCode === null) {
    child.stdin.end();
    setTimeout(() => child.kill("SIGKILL"), 3000).unref();
  }
}
const headers = { authorization: `Bearer ${token}` };
async function voices() {
  const response = await fetch(`${endpoint}/v1/audio/voices`, { headers });
  return (await response.json()).data;
}
async function synthesize(request) {
  const response = await fetch(`${endpoint}/v1/audio/speech`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      model: request.route === "neural" ? "qwen3-tts-1.7b" : "apple-speech",
      input: request.text,
      voice: request.voiceId,
      response_format: "wav",
      speed: request.speed,
      ...(request.pitch ? { pitch: request.pitch } : {}),
      ...(request.emotion ? { emotion: request.emotion } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Speech failed ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return new Uint8Array(await response.arrayBuffer());
}
const watchdog = setTimeout(() => {
  console.error("dub-project exceeded 170 seconds");
  stopEngine();
  process.exit(3);
}, 170_000);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---- fixture --------------------------------------------------------------------------------------
const RATE = 24_000;
function bed(durationMs) {
  const frames = Math.round((durationMs / 1000) * RATE);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  let seed = 1569;
  const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 2;
  for (let index = 0; index < frames; index += 1) {
    const t = index / RATE;
    const swell = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.4 * t);
    const chord =
      Math.sin(2 * Math.PI * 130.8 * t) + 0.7 * Math.sin(2 * Math.PI * 164.8 * t) + 0.6 * Math.sin(2 * Math.PI * 196 * t);
    left[index] = 0.07 * chord * (0.6 + 0.4 * swell) + 0.015 * noise();
    right[index] = 0.07 * chord * (0.6 + 0.4 * (1 - swell)) + 0.015 * noise();
  }
  return { sampleRate: RATE, channels: [left, right] };
}
function pickVoice(list, language, names) {
  const inLanguage = list.filter((voice) => voice.language === language);
  for (const name of names) {
    const found = inLanguage.find((voice) => voice.name === name);
    if (found) return found;
  }
  return inLanguage[0];
}

async function fixture() {
  const list = await voices();
  const english = [pickVoice(list, "en-US", ["Samantha", "Eddy"]), pickVoice(list, "en-US", ["Reed", "Rocko", "Flo", "Alex"])];
  const spanish = [pickVoice(list, "es-ES", ["Monica", "Mónica", "Flo"]), pickVoice(list, "es-ES", ["Jorge", "Reed", "Rocko", "Eddy"])];
  if (new Set(english.map((voice) => voice?.id)).size < 2 || new Set(spanish.map((voice) => voice?.id)).size < 2) {
    throw new Error("Need two distinct en-US and two distinct es-ES voices installed.");
  }
  const lines = [
    { speaker: "ana", startMs: 600, en: "Good morning, did you finish the report?", es: "Buenos días, ¿terminaste el informe?" },
    { speaker: "ben", startMs: 3700, en: "Almost. I will send it before lunch.", es: "Casi. Lo enviaré antes del almuerzo." },
    { speaker: "ana", startMs: 7000, en: "Perfect, thank you very much.", es: "Perfecto, muchas gracias." },
  ];
  const durationMs = 10_500;
  const background = bed(durationMs);
  const source = { sampleRate: RATE, channels: background.channels.map((channel) => Float32Array.from(channel)) };
  const slots = [];
  for (const line of lines) {
    const voice = english[line.speaker === "ana" ? 0 : 1];
    const wav = lib.parsePcm16Wav(await synthesize({ route: "system", voiceId: voice.id, text: line.en, speed: 1 }));
    const trimmed = lib.trimSilence(lib.monoOf(wav), wav.sampleRate).samples;
    const resampled = lib.resampleLinear(trimmed, wav.sampleRate, RATE);
    const start = Math.round((line.startMs / 1000) * RATE);
    for (const channel of source.channels) {
      for (let index = 0; index < resampled.length && start + index < channel.length; index += 1) {
        channel[start + index] += resampled[index];
      }
    }
    // The second line gets a deliberately tight slot so the timing fit has to speed it up.
    const tight = line.speaker === "ben" ? 1900 : undefined;
    slots.push({ ...line, endMs: tight ? line.startMs + tight : Math.round(line.startMs + (resampled.length / RATE) * 1000) + 250 });
  }
  const project = {
    version: 1,
    id: "row1569-demo",
    title: "Two-speaker office dialogue, English to Spanish",
    createdAt: new Date().toISOString(),
    source: {
      fileName: "source.wav",
      durationMs,
      sampleRate: RATE,
      language: "en-US",
      rightsStatement: "Synthetic clip generated by this script from the local engine's system voices; no third-party media.",
    },
    targetLanguage: "es-ES",
    speakers: [
      { id: "ana", label: "Ana", voice: { kind: "system", voiceId: spanish[0].id } },
      { id: "ben", label: "Ben", voice: { kind: "system", voiceId: spanish[1].id } },
    ],
    segments: slots.map((slot, index) => ({
      id: `s${index + 1}`,
      speakerId: slot.speaker,
      startMs: slot.startMs,
      endMs: slot.endMs,
      sourceText: slot.en,
      text: slot.es,
    })),
    background: { mode: "stem", duckDb: 18, fadeMs: 80 },
  };
  return { project, source: lib.encodePcm16Wav(source), stem: lib.encodePcm16Wav(background), english, spanish };
}

// ---- measurements from the exported files only -------------------------------------------------------
function dominantF0(samples, rate) {
  // Autocorrelation pitch over the loudest 60 ms window, 70-400 Hz.
  const window = Math.round(0.06 * rate);
  let bestStart = 0;
  let bestEnergy = 0;
  for (let start = 0; start + window < samples.length; start += Math.round(0.01 * rate)) {
    let energy = 0;
    for (let index = 0; index < window; index += 1) energy += samples[start + index] ** 2;
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }
  let bestLag = 0;
  let bestCorrelation = 0;
  for (let lag = Math.round(rate / 400); lag <= Math.round(rate / 70); lag += 1) {
    let sum = 0;
    for (let index = 0; index + lag < window; index += 1) sum += samples[bestStart + index] * samples[bestStart + index + lag];
    if (sum > bestCorrelation) {
      bestCorrelation = sum;
      bestLag = lag;
    }
  }
  return bestLag === 0 ? null : Math.round((rate / bestLag) * 10) / 10;
}

function residualSegments(mixBytes, stemBytes, rendered) {
  const mix = lib.parsePcm16Wav(mixBytes);
  const stem = lib.parsePcm16Wav(stemBytes);
  const rate = mix.sampleRate;
  const residual = new Float32Array(mix.channels[0].length);
  for (let index = 0; index < residual.length; index += 1) residual[index] = mix.channels[0][index] - stem.channels[0][index];
  return rendered.map((segment) => {
    const from = Math.max(0, Math.round(((segment.actualStartMs - 200) / 1000) * rate));
    const to = Math.min(residual.length, Math.round(((segment.actualEndMs + 200) / 1000) * rate));
    const part = residual.slice(from, to);
    const threshold = 0.02;
    let first = 0;
    while (first < part.length && Math.abs(part[first]) < threshold) first += 1;
    let last = part.length - 1;
    while (last > first && Math.abs(part[last]) < threshold) last -= 1;
    const measuredStartMs = (from + first) / rate * 1000;
    const measuredEndMs = (from + last + 1) / rate * 1000;
    return {
      segmentId: segment.segmentId,
      speakerId: segment.speakerId,
      slotMs: [segment.slotStartMs, segment.slotEndMs],
      reportedMs: [segment.actualStartMs, segment.actualEndMs],
      measuredFromMixMs: [Math.round(measuredStartMs), Math.round(measuredEndMs)],
      startErrorMs: Math.round(measuredStartMs - segment.actualStartMs),
      endErrorMs: Math.round(measuredEndMs - segment.actualEndMs),
      withinSlot: measuredEndMs <= segment.slotEndMs + 30,
      f0Hz: dominantF0(part, rate),
      fit: segment.fit,
      speed: segment.speed,
    };
  });
}

try {
  await mkdir(outDir, { recursive: true });
  await startEngine();
  if (args.includes("--fixture")) {
    const made = await fixture();
    await writeFile(join(outDir, "source.wav"), made.source);
    await writeFile(join(outDir, "stem.wav"), made.stem);
    const acceptance = {
      engine: { binary: engineBin, sha256: sha(await readFile(engineBin)) },
      fixture: { englishVoices: made.english.map((v) => v.id), spanishVoices: made.spanish.map((v) => v.id) },
      micCameraScreen: "not opened: all audio comes from engine speech synthesis and generated tones",
      runs: {},
    };
    const cache = new Map();
    // 1. Stem mode.
    const stemRun = await lib.renderDubbingProject({ project: made.project, source: made.source, stem: made.stem, synthesize, cache });
    const stemFiles = await lib.exportDubbingProject(join(outDir, "stem"), stemRun);
    acceptance.runs.stem = {
      files: stemFiles,
      mix: stemRun.mix,
      synthesisCalls: stemRun.synthesisCalls,
      segments: residualSegments(await readFile(stemFiles.mix), made.stem, stemRun.rendered),
    };
    // 2. Duck mode over the original mix (no stem), same cache.
    const duckProject = { ...made.project, id: "row1569-demo-duck", background: { mode: "duck", duckDb: 18, fadeMs: 80 } };
    const duckRun = await lib.renderDubbingProject({ project: duckProject, source: made.source, synthesize, cache });
    const duckFiles = await lib.exportDubbingProject(join(outDir, "duck"), duckRun);
    acceptance.runs.duck = {
      files: duckFiles,
      mix: duckRun.mix,
      reusedSegmentIds: duckRun.reusedSegmentIds,
      synthesisCalls: duckRun.synthesisCalls,
    };
    // 3. Edit one segment from the exported project, reload it from disk, re-render.
    const reloaded = JSON.parse(await readFile(stemFiles.project, "utf8"));
    reloaded.segments[1].text = "Casi listo. Lo enviaré antes de comer.";
    const editedRun = await lib.renderDubbingProject({ project: reloaded, source: made.source, stem: made.stem, synthesize, cache });
    const editedFiles = await lib.exportDubbingProject(join(outDir, "edited"), editedRun);
    acceptance.runs.edited = {
      files: editedFiles,
      synthesizedSegmentIds: editedRun.synthesizedSegmentIds,
      reusedSegmentIds: editedRun.reusedSegmentIds,
      mix: editedRun.mix,
    };
    // 4. Idempotent re-render of the reloaded unedited project.
    const again = await lib.renderDubbingProject({
      project: JSON.parse(await readFile(stemFiles.project, "utf8")),
      source: made.source,
      stem: made.stem,
      synthesize,
      cache,
    });
    acceptance.runs.reload = {
      synthesisCalls: again.synthesisCalls,
      mixSha256: sha(again.mixWav),
      firstMixSha256: sha(stemRun.mixWav),
      identical: sha(again.mixWav) === sha(stemRun.mixWav),
    };
    // 5. Refusals.
    const refusals = {};
    const consentless = structuredClone(made.project);
    consentless.speakers[0].voice = { kind: "cloned", referenceFile: "ana-reference.wav" };
    refusals.clonedWithoutConsent = lib.validateDubbingProject(consentless).issues.map((issue) => issue.code);
    const consented = structuredClone(consentless);
    consented.speakers[0].consent = {
      subject: "Ana",
      statement: "Ana agreed in writing to a synthetic copy of her voice.",
      confirmedAt: new Date().toISOString(),
    };
    try {
      await lib.renderDubbingProject({ project: consented, source: made.source, stem: made.stem, synthesize });
    } catch (error) {
      refusals.clonedWithConsentAtRender = error.issues?.map((issue) => issue.code) ?? String(error);
    }
    const emotion = structuredClone(made.project);
    emotion.segments[0].emotion = "happy";
    refusals.emotionOnAppleVoice = lib.validateDubbingProject(emotion).issues.map((issue) => issue.code);
    acceptance.refusals = refusals;
    acceptance.limits = [
      "duck mode attenuates the original mix; the original speech is not separated or removed",
      "speaker separation of a mixed source (diarization) was not run: the diarization model is not installed",
      "intelligibility was not measured by an independent recognizer: no recognition model is installed and system recognition prompts for permission",
      "no lip synchronization",
    ];
    await writeFile(join(outDir, "acceptance.json"), `${JSON.stringify(acceptance, null, 2)}\n`);
    console.log(JSON.stringify(acceptance, null, 2));
  } else {
    const projectPath = args.find((value) => !value.startsWith("--") && value.endsWith(".json"));
    if (!projectPath || !flag("--source")) throw new Error("A project.json and --source are required.");
    const result = await lib.renderDubbingProject({
      project: JSON.parse(await readFile(projectPath, "utf8")),
      source: new Uint8Array(await readFile(flag("--source"))),
      ...(flag("--stem") ? { stem: new Uint8Array(await readFile(flag("--stem"))) } : {}),
      synthesize,
    });
    const files = await lib.exportDubbingProject(outDir, result);
    console.log(JSON.stringify({ files, mix: result.mix, rendered: result.rendered }, null, 2));
  }
} catch (error) {
  if (error?.issues) console.error(JSON.stringify({ refused: error.issues }, null, 2));
  else console.error(error?.stack ?? String(error));
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  stopEngine();
  await rm(work, { recursive: true, force: true });
}
