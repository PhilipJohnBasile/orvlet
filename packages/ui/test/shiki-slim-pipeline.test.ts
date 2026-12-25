// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { bundledLanguagesInfo } from "@orvlet/shared/native-syntax";
import { DIFFS_PREFERRED_HIGHLIGHTER } from "../src/lib/diffsHighlighterEngine.js";
import { CODE_PREVIEW_THEME_OPTIONS } from "../src/lib/codePreviewPreferences.js";
import { createHighlightWorkerHighlighter } from "../src/lib/highlightWorkerHighlighter.js";
import { getCoreLanguageLoader, normalizeCodeLanguage, shouldUseSyntaxHighlighting } from "../src/lib/shikiCoreLanguages.js";
import { highlightCode, type TokenizedCode } from "../src/lib/shikiHighlighter.js";
import { ORVLET_CODE_SHIKI_THEME, ORVLET_DIFFS_DARK_THEME, ORVLET_DIFFS_LIGHT_THEME } from "../src/lib/orvletShikiTheme.js";

test("every curated grammar loads its canonical registration and accepts its Shiki aliases", async () => {
  const curated = bundledLanguagesInfo.filter(({ id }) => getCoreLanguageLoader(id) && normalizeCodeLanguage(id) === id);
  assert.equal(curated.length, 64);
  for (const { id, aliases = [] } of curated) {
    const registration = await getCoreLanguageLoader(id)!();
    assert.ok(registration.default.some((grammar) => grammar.name === id), id);
    for (const alias of aliases) assert.equal(normalizeCodeLanguage(alias), id);
  }
  for (const [alias, id] of Object.entries({ " TS ": "typescript", H: "c", hpp: "cpp", metal: "cpp", M: "objective-c", mm: "objective-cpp", pwsh: "powershell" })) {
    assert.equal(normalizeCodeLanguage(alias), id);
  }
});

test("plain text, log and unsupported fences return the complete source immediately", () => {
  const code = "first\n\nlast\n";
  for (const language of ["", "log", "output", "txt", "text", "plaintext", "wolfram", "constructor", "__proto__"]) {
    assert.equal(shouldUseSyntaxHighlighting(language), false);
    assert.equal(normalizeCodeLanguage(language), language === "log" ? "log" : "text");
    const result = highlightCode(code, language, "github-dark");
    assert.equal(result?.tokens.map((line) => line.map((token) => token.content).join("")).join("\n"), code);
  }
});

test("the core engine tokenizes with every selectable and CSS-variable preview theme", async () => {
  const themes = [...CODE_PREVIEW_THEME_OPTIONS.map(({ value }) => value), ORVLET_CODE_SHIKI_THEME, ORVLET_DIFFS_LIGHT_THEME, ORVLET_DIFFS_DARK_THEME];
  const highlighter = await createHighlightWorkerHighlighter(["typescript"], themes);
  try {
    for (const theme of themes) {
      const { tokens } = highlighter.codeToTokens("const n: number = 42", { lang: "typescript", theme });
      assert.ok(new Set(tokens.flat().map((token) => token.color)).size > 1, theme);
    }
  } finally {
    highlighter.dispose();
  }
});

test("the in-thread fallback renders an alias and falls back for a legacy theme", async () => {
  const code = "const answer: number = 42";
  const tokenize = (theme: "github-light" | "nord") => new Promise<TokenizedCode>((resolve) => {
    highlightCode(code, " TS ", theme, resolve);
  });
  const result = await tokenize("nord");
  assert.ok(new Set(result.tokens.flat().map((token) => token.color)).size > 1);
  assert.deepEqual(result, await tokenize("github-light"));
});

// Set this to the production assets directory after a desktop Vite build.
const assets = process.env.ORVLET_TEST_RENDERER_ASSETS;
async function startBuiltWorker(t: TestContext, stem: string): Promise<Worker> {
  const names = await readdir(assets!);
  const entries = names.filter((name) => name.startsWith(`${stem}-`) && name.endsWith(".js"));
  assert.equal(entries.length, 1);
  const entry = join(assets!, entries[0]!);
  if (stem === "highlight.worker") assert.ok((await stat(entry)).size < 1_500_000);

  // Supply the browser message interface to the emitted module in a separate CPU thread.
  const bootstrap = `
    import { parentPort, workerData } from "node:worker_threads";
    globalThis.self = globalThis;
    globalThis.postMessage = (message) => parentPort.postMessage(message);
    const events = new EventTarget();
    self.addEventListener = events.addEventListener.bind(events);
    await import(workerData);
    parentPort.on("message", (data) => {
      const event = new MessageEvent("message", { data });
      events.dispatchEvent(event);
      self.onmessage?.(event);
    });
  `;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), {
    workerData: pathToFileURL(entry).href,
    execArgv: [],
  });
  t.after(async () => { await worker.terminate(); });
  return worker;
}

test("the emitted highlight worker loads shared grammars without a DOM", { skip: !assets, timeout: 20_000 }, async (t) => {
  const worker = await startBuiltWorker(t, "highlight.worker");
  const code = "<script>const answer = 42;</script>";
  const response = once(worker, "message");
  worker.postMessage({ id: 7, language: "vue", theme: "github-dark", code });
  const [result] = await response as [{ id: number; error?: string; tokens: TokenizedCode["tokens"] }];
  assert.equal(result.error, undefined);
  assert.equal(result.id, 7);
  assert.equal(result.tokens.flat().map((token) => token.content).join(""), code);
  assert.ok(new Set(result.tokens.flat().map((token) => token.color)).size > 1);
});

test("the emitted diff worker installs its listener and initializes Oniguruma WASM", { skip: !assets, timeout: 20_000 }, async (t) => {
  const worker = await startBuiltWorker(t, "diffs.worker");
  const response = once(worker, "message");
  worker.postMessage({
    id: "init",
    type: "initialize",
    preferredHighlighter: DIFFS_PREFERRED_HIGHLIGHTER,
    renderOptions: { theme: "github-dark" },
    resolvedThemes: [],
  });
  const [result] = await response;
  assert.equal(result.type, "success", result.error);
  assert.equal(result.requestType, "initialize");
  assert.equal(result.id, "init");
});
