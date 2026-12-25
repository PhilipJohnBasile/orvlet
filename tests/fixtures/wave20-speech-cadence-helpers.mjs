// Row 1143: bounded observers forward genuine browser speech/media calls unchanged.
import assert from "node:assert/strict";
import { waitFor } from "./wave20-editor-library-helpers.mjs";

const comparison =
  "Listen to this phrase while comparing the pace of the heading, ordinary prose, and list.";
export const SPEECH_MARKDOWN = [
  `# ${comparison}`,
  "",
  comparison,
  "",
  "> **Warning:** Review this local change before continuing.",
  "",
  "Error: The disposable example could not be completed.",
  "",
  `- ${comparison}`,
  "",
  "```js",
  'const FENCED_CODE_MUST_NOT_BE_SPOKEN = "fixture";',
  "```",
  "",
  '    const INDENTED_CODE_MUST_NOT_BE_SPOKEN = "fixture";',
  "",
  "The cadence reading is now complete.",
].join("\n");
export const REPLACEMENT_TEXT =
  "This second reading replaces the first. Only this turn should now be speaking.";
export const EXPECTED_CHUNKS = [
  { text: comparison, rate: 0.88, pitch: 0.94 },
  { text: comparison, rate: 1, pitch: 1 },
  { text: "Warning: Review this local change before continuing.", rate: 0.82, pitch: 0.9 },
  { text: "Error: The disposable example could not be completed.", rate: 0.82, pitch: 0.9 },
  { text: comparison, rate: 1.12, pitch: 1.04 },
  { text: "Code block omitted.", rate: 1, pitch: 1 },
  { text: "Code block omitted.", rate: 1, pitch: 1 },
  { text: "The cadence reading is now complete.", rate: 1, pitch: 1 },
];
export const INVALID_VOICE = "com.apple.speech.synthesis.voice.orvlet-fixture-unavailable";
export const SPEECH_SOURCE_PATHS = [
  "packages/ui/src/v4/readAloud.ts",
  "packages/ui/src/v4/ReadAloudAction.tsx",
  "packages/ui/src/v4/ConversationRowView.tsx",
  "packages/ui/src/settings/VoiceEngineRows.tsx",
  "packages/ui/src/settings/VoiceSection.tsx",
  "packages/ui/src/v4/assistantCopyFormats.ts",
  "packages/desktop/src/main/orvletEngineVoice.ts",
  "packages/desktop/src/main/orvletEngine.ts",
  "packages/desktop/src/main/orvletEngineProcess.ts",
  "packages/desktop/src/preload/index.ts",
  "packages/desktop/src/renderer/src/desktopPlatform.ts",
  "packages/services/src/model-provider/orvletEngineMedia.ts",
  "packages/shared/src/orvlet-engine.ts",
  ...["EngineSpeechHost", "NativeSpeechSynthesis", "LocalSpeechSynthesisRequest"].map(
    (name) => `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/${name}.swift`,
  ),
];

export async function installSpeechObservers(app, page) {
  const expected = EXPECTED_CHUNKS.map((chunk) => chunk.text);
  await app.evaluate(
    (_electron, { expected }) => {
      const probe = { phase: "setup", serialized: [], transport: [], overflow: false };
      globalThis.__speechCadence = probe;
      const capPush = (items, item) => {
        if (items.length < 100) items.push(item);
        else probe.overflow = true;
      };
      const original = JSON.stringify;
      JSON.stringify = function (...args) {
        const value = Reflect.apply(original, this, args);
        // Observe the exact serialization returned to the production caller; do not inspect headers.
        if (
          typeof value === "string" &&
          value.length <= 65536 &&
          value.includes('"model":"apple-speech"')
        ) {
          try {
            const body = JSON.parse(value);
            if (
              body.model === "apple-speech" &&
              typeof body.input === "string" &&
              typeof body.voice === "string"
            ) {
              capPush(probe.serialized, {
                phase: probe.phase,
                inputLength: body.input.length,
                expectedMatches: expected.map((text) => text === body.input),
                codeAbsent:
                  !/FENCED_CODE_MUST_NOT_BE_SPOKEN|INDENTED_CODE_MUST_NOT_BE_SPOKEN/u.test(
                    body.input,
                  ),
                speed: body.speed,
                voice: body.voice,
                model: body.model,
                format: body.response_format,
              });
            }
          } catch {
            /* Observation never changes the production serialization result. */
          }
        }
        return value;
      };
      const { channel } = process.getBuiltinModule("diagnostics_channel");
      const records = new WeakMap();
      channel("undici:request:create").subscribe(({ request }) => {
        try {
          if (!request.path.endsWith("/audio/speech")) return;
          const origin = new URL(request.origin);
          const record = {
            phase: probe.phase,
            loopback: origin.hostname === "127.0.0.1" || origin.hostname === "localhost",
            method: request.method,
          };
          records.set(request, record);
          capPush(probe.transport, record);
        } catch {
          probe.overflow = true;
        }
      });
      channel("undici:request:headers").subscribe(({ request, response }) => {
        const record = records.get(request);
        if (record) record.status = response.statusCode;
      });
      channel("undici:request:trailers").subscribe(({ request }) => {
        const record = records.get(request);
        if (record) record.completed = true;
      });
      channel("undici:request:error").subscribe(({ request }) => {
        const record = records.get(request);
        if (record) record.failed = true;
      });
    },
    { expected },
  );
  await page.evaluate(
    ({ expected }) => {
      const probe = {
        phase: "setup",
        utterances: [],
        media: [],
        controls: [],
        microphoneAttempts: 0,
        overflow: false,
      };
      const elements = new Map();
      window.__speechCadence = probe;
      const capPush = (items, item) => {
        if (items.length < 100) items.push(item);
        else probe.overflow = true;
      };
      const synthesis = window.speechSynthesis;
      const speak = synthesis.speak;
      synthesis.speak = function (utterance) {
        const record = {
          phase: probe.phase,
          expectedMatches: expected.map((text) => text === utterance.text),
          codeAbsent: !/FENCED_CODE_MUST_NOT_BE_SPOKEN|INDENTED_CODE_MUST_NOT_BE_SPOKEN/u.test(
            utterance.text,
          ),
          rate: utterance.rate,
          pitch: utterance.pitch,
          local: utterance.voice?.localService === true,
          voice: utterance.voice?.name,
          language: utterance.voice?.lang,
          events: {},
        };
        capPush(probe.utterances, record);
        for (const name of ["start", "end", "pause", "resume", "boundary", "error"]) {
          utterance.addEventListener(name, (event) => {
            if (event.isTrusted) record.events[name] = (record.events[name] ?? 0) + 1;
            if (name === "boundary") record.lastCharIndex = event.charIndex;
            if (name === "error") record.error = event.error;
          });
        }
        return Reflect.apply(speak, this, [utterance]);
      };
      for (const name of ["pause", "resume", "cancel"]) {
        const original = synthesis[name];
        synthesis[name] = function (...args) {
          capPush(probe.controls, { phase: probe.phase, name });
          return Reflect.apply(original, this, args);
        };
      }
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        if (this.src.startsWith("blob:") && !elements.has(this)) {
          const record = {
            phase: probe.phase,
            events: {},
            maxTime: 0,
            muted: this.muted,
            volume: this.volume,
          };
          elements.set(this, record);
          capPush(probe.media, record);
          for (const name of ["playing", "pause", "timeupdate", "ended", "error"]) {
            this.addEventListener(name, (event) => {
              if (event.isTrusted) record.events[name] = (record.events[name] ?? 0) + 1;
              record.maxTime = Math.max(record.maxTime, this.currentTime);
              if (Number.isFinite(this.duration)) record.duration = this.duration;
            });
          }
        }
        return Reflect.apply(play, this, args);
      };
      probe.snapshot = () => ({
        ...probe,
        snapshot: undefined,
        native: {
          speaking: synthesis.speaking,
          paused: synthesis.paused,
          pending: synthesis.pending,
        },
        activeMedia: [...elements.entries()]
          .filter(([element]) => element.src.startsWith("blob:"))
          .map(([element, record]) => ({
            phase: record.phase,
            paused: element.paused,
            ended: element.ended,
            time: element.currentTime,
          })),
      });
      if (navigator.mediaDevices?.getUserMedia)
        navigator.mediaDevices.getUserMedia = async () => {
          probe.microphoneAttempts += 1;
          throw new Error("The speech playback fixture never captures a microphone.");
        };
    },
    { expected },
  );
}

export async function speechSnapshot(app, page, phase) {
  const [main, renderer] = await Promise.all([
    app.evaluate(() => globalThis.__speechCadence),
    page.evaluate(() => window.__speechCadence.snapshot()),
  ]);
  assert.equal(main.overflow || renderer.overflow, false, "observation stays bounded");
  assert.equal(renderer.microphoneAttempts, 0, "no microphone capture was requested");
  return {
    serialized: main.serialized.filter((item) => item.phase === phase),
    transport: main.transport.filter((item) => item.phase === phase),
    utterances: renderer.utterances.filter((item) => item.phase === phase),
    media: renderer.media.filter((item) => item.phase === phase),
    controls: renderer.controls.filter((item) => item.phase === phase),
    native: renderer.native,
    activeMedia: renderer.activeMedia,
  };
}

export async function setSpeechPhase(app, page, phase) {
  await app.evaluate((_electron, value) => {
    globalThis.__speechCadence.phase = value;
  }, phase);
  await page.evaluate((value) => {
    window.__speechCadence.phase = value;
  }, phase);
}

export function validateCadenceObservation(backend, observed) {
  const chunks = backend === "system" ? observed.utterances : observed.serialized;
  assert.equal(
    chunks.length,
    EXPECTED_CHUNKS.length,
    "all fixed fixture chunks reached the backend in order",
  );
  for (const [index, chunk] of chunks.entries()) {
    assert.equal(chunk.expectedMatches[index], true, `exact cleaned chunk ${index}`);
    assert.equal(chunk.codeAbsent, true, "raw code never reached the backend");
    assert.equal(backend === "system" ? chunk.rate : chunk.speed, EXPECTED_CHUNKS[index].rate);
    if (backend === "system") {
      assert.equal(chunk.pitch, EXPECTED_CHUNKS[index].pitch);
      assert.equal(chunk.local, true);
      assert.ok(chunk.events.start > 0 && chunk.events.end > 0, "genuine native start/end events");
      assert.equal(chunk.events.error ?? 0, 0);
    }
  }
  if (backend === "engine") {
    assert.equal(observed.transport.length, EXPECTED_CHUNKS.length);
    assert.ok(
      observed.transport.every(
        (item) => item.loopback && item.method === "POST" && item.status === 200 && item.completed,
      ),
    );
    assert.equal(observed.utterances.length, 0, "no system voice fallback");
    assert.equal(observed.media.length, EXPECTED_CHUNKS.length);
    assert.ok(
      observed.media.every(
        (item) =>
          item.events.playing > 0 &&
          item.events.ended > 0 &&
          item.maxTime > 0 &&
          !item.muted &&
          item.volume > 0 &&
          !item.events.error,
      ),
      "real unmuted media playback advanced and completed",
    );
  }
  return {
    backend,
    chunks: chunks.length,
    nativePlaybackEventsObserved: true,
    audibleQualityVerified: false,
  };
}

export async function chooseEngineVoice(page) {
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-voice").click();
  await page.getByTestId("settings-voice-read-aloud-show-voices").click();
  const select = page.getByTestId("settings-voice-read-aloud-voice");
  await select.waitFor({ timeout: 60_000 });
  await select.click();
  const options = page.getByRole("option");
  const labels = await options.allTextContents();
  const selected = labels.find((label) => /\(en[-_]/iu.test(label));
  assert.ok(selected, "an already-installed English Apple Engine voice is listed");
  await page.getByRole("option", { name: selected, exact: true }).click();
  await waitFor(
    async () => (await select.innerText()).trim() === selected.trim(),
    "chosen Engine voice displayed",
  );
  await page.getByTestId("settings-back-button").click();
  return selected.trim();
}

export function runSpeechEvidenceSelfTest() {
  const utterances = EXPECTED_CHUNKS.map((chunk, index) => ({
    ...chunk,
    expectedMatches: EXPECTED_CHUNKS.map((_, other) => index === other),
    codeAbsent: true,
    local: true,
    events: { start: 1, end: 1 },
  }));
  assert.equal(validateCadenceObservation("system", { utterances }).chunks, 8);
  const missingEvents = structuredClone(utterances);
  missingEvents[0].events = {};
  assert.throws(() => validateCadenceObservation("system", { utterances: missingEvents }));
  const wrongCadence = structuredClone(utterances);
  wrongCadence[0].rate = 1;
  assert.throws(() => validateCadenceObservation("system", { utterances: wrongCadence }));
  const codeLeak = structuredClone(utterances);
  codeLeak[0].codeAbsent = false;
  assert.throws(() => validateCadenceObservation("system", { utterances: codeLeak }));
  const engine = {
    serialized: utterances.map((item) => ({ ...item, speed: item.rate })),
    utterances: [],
    transport: utterances.map(() => ({
      loopback: true,
      method: "POST",
      status: 200,
      completed: true,
    })),
    media: utterances.map(() => ({
      events: { playing: 1, ended: 1 },
      maxTime: 1,
      muted: false,
      volume: 1,
    })),
  };
  assert.equal(validateCadenceObservation("engine", engine).audibleQualityVerified, false);
  engine.media[0].maxTime = 0;
  assert.throws(() => validateCadenceObservation("engine", engine));
  console.log(
    "Six pure evidence-validator checks passed; no app, speech, audio, or microphone was started.",
  );
}
