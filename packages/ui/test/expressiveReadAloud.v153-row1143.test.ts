// Row 1143: deterministic Markdown cadence rules and delivery to the two existing local voices.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ENGINE_READ_ALOUD_CHUNK_CHARS,
  isReadingAloud,
  prepareExpressiveReadAloud,
  startEngineReadAloud,
  startReadAloud,
  stopReadAloud,
  type ReadAloudPlayer,
} from "../src/v4/readAloud.js";

const sample = [
  "# Summary",
  "",
  "A normal sentence.",
  "",
  "An error could happen in this ordinary sentence.",
  "",
  "> ⚠️ **Warning:** Stop and review this change.",
  "",
  "Error: The local test failed.",
  "",
  "- First item",
  "- Second item",
  "- [x] Third item",
  "",
  "~~~ts",
  'const privateValue = "do not speak this";',
  "~~~",
  "",
  '    const indentedSecret = "also private";',
  "",
  "> ```js",
  '> const quotedSecret = "inside a quote";',
  "> ```",
].join("\n");

test("explicit headings, warning labels, lists, and fenced code receive deterministic speech chunks", () => {
  const chunks = prepareExpressiveReadAloud(sample);
  const find = (text: string) => chunks.find((chunk) => chunk.text.includes(text));

  assert.deepEqual(find("Summary"), {
    kind: "heading",
    text: "Summary",
    rate: 0.88,
    pitch: 0.94,
  });
  assert.deepEqual(find("A normal sentence."), {
    kind: "body",
    text: "A normal sentence.",
    rate: 1,
    pitch: 1,
  });
  assert.deepEqual(find("An error could happen"), {
    kind: "body",
    text: "An error could happen in this ordinary sentence.",
    rate: 1,
    pitch: 1,
  });
  assert.deepEqual(find("Stop and review"), {
    kind: "warning",
    text: "Warning: Stop and review this change.",
    rate: 0.82,
    pitch: 0.9,
  });
  assert.deepEqual(find("The local test failed."), {
    kind: "warning",
    text: "Error: The local test failed.",
    rate: 0.82,
    pitch: 0.9,
  });
  const list = chunks.filter((chunk) => chunk.kind === "list");
  assert.ok(list.length > 0);
  assert.ok(list.every((chunk) => chunk.rate === 1.12 && chunk.pitch === 1.04));
  assert.match(list.map((chunk) => chunk.text).join(" "), /First item.*Second item.*Third item/u);
  assert.equal(list.some((chunk) => chunk.text.includes("[x]")), false);
  assert.deepEqual(find("Code block omitted."), {
    kind: "code-summary",
    text: "Code block omitted.",
    rate: 1,
    pitch: 1,
  });
  assert.equal(chunks.filter((chunk) => chunk.kind === "code-summary").length, 3);
  assert.equal(
    chunks.some((chunk) =>
      ["privateValue", "indentedSecret", "quotedSecret"].some((name) => chunk.text.includes(name)),
    ),
    false,
  );
});

test("system voice utterances receive each deterministic rate and pitch", () => {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorUtterance = Object.getOwnPropertyDescriptor(globalThis, "SpeechSynthesisUtterance");
  const spoken: FakeUtterance[] = [];
  class FakeUtterance {
    voice: SpeechSynthesisVoice | null = null;
    lang = "";
    rate = 1;
    pitch = 1;
    onend: ((event: SpeechSynthesisEvent) => void) | null = null;
    onerror: ((event: SpeechSynthesisErrorEvent) => void) | null = null;
    constructor(readonly text: string) {}
  }
  const speechSynthesis = {
    getVoices: () => [{ name: "Local English", lang: "en-US", localService: true, default: true }],
    speak: (utterance: SpeechSynthesisUtterance) => spoken.push(utterance as unknown as FakeUtterance),
    cancel: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
  } as unknown as SpeechSynthesis;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { speechSynthesis } as unknown as Window,
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", { configurable: true, value: FakeUtterance });
  try {
    assert.equal(startReadAloud("row:1143", sample, "en-US"), true);
    assert.equal(isReadingAloud("row:1143"), true);
    assert.ok(spoken.some((utterance) => utterance.text === "Summary" && utterance.rate === 0.88 && utterance.pitch === 0.94));
    assert.ok(
      spoken.some(
        (utterance) =>
          utterance.text.startsWith("Warning:") && utterance.rate === 0.82 && utterance.pitch === 0.9,
      ),
    );
    assert.ok(spoken.some((utterance) => utterance.text.startsWith("Error:") && utterance.rate === 0.82 && utterance.pitch === 0.9));
    assert.ok(spoken.some((utterance) => utterance.rate === 1.12 && utterance.pitch === 1.04));
    assert.equal(spoken.filter((utterance) => utterance.text === "Code block omitted.").length, 3);
    assert.equal(
      spoken.some((utterance) =>
        ["privateValue", "indentedSecret", "quotedSecret"].some((name) => utterance.text.includes(name)),
      ),
      false,
    );
  } finally {
    stopReadAloud();
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (priorUtterance) Object.defineProperty(globalThis, "SpeechSynthesisUtterance", priorUtterance);
    else Reflect.deleteProperty(globalThis, "SpeechSynthesisUtterance");
  }
});

test("engine speech renders cleaned chunks in order and forwards the existing speed value", async () => {
  const rendered: Array<{ text: string; speed: number }> = [];
  const player: ReadAloudPlayer = {
    play: async () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    stop: () => undefined,
  };
  assert.equal(
    startEngineReadAloud("row:1143-engine", sample, {
      render: async (text, speed) => {
        rendered.push({ text, speed });
        return { ok: true, audio: new TextEncoder().encode(text) };
      },
      onError: (message) => assert.fail(message),
      createPlayer: () => player,
    }),
    true,
  );
  for (let attempt = 0; attempt < 20 && isReadingAloud("row:1143-engine"); attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.deepEqual(
    rendered,
    prepareExpressiveReadAloud(sample, ENGINE_READ_ALOUD_CHUNK_CHARS).map(({ text, rate }) => ({ text, speed: rate })),
  );
  assert.ok(rendered.some((entry) => entry.text === "Summary" && entry.speed === 0.88));
  assert.ok(rendered.some((entry) => entry.text.startsWith("Warning:") && entry.speed === 0.82));
  assert.ok(rendered.some((entry) => entry.text.startsWith("Error:") && entry.speed === 0.82));
  assert.ok(rendered.some((entry) => entry.text.includes("First item") && entry.speed === 1.12));
  assert.equal(rendered.filter((entry) => entry.text === "Code block omitted." && entry.speed === 1).length, 3);
  assert.equal(
    rendered.some((entry) => ["privateValue", "indentedSecret", "quotedSecret"].some((name) => entry.text.includes(name))),
    false,
  );
  assert.equal(isReadingAloud("row:1143-engine"), false);
});
