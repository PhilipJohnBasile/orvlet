// Row 2836 (specs/native-cosine-topk-row2836.md): the LOCAL-FILE SEARCH and CODE MAP callers of the native cosine helper in the
// built app, on this repository as the corpus. Phase "native": the helper is used for these small corpora by lowering
// ORVLET_COSINE_NATIVE_MIN_ELEMENTS to 0 (the default is 4,000,000 elements). Phase "js": the same app home, native forced off.
//  - Local file search: Search files on this Mac... over up to 150 of this repo's images, real CLIP model (512-dim) on the Orvlet
//    Engine; meaning queries typed in the dialog.
//  - Code map: Settings -> Code map Build + Build embeddings over copies of packages/services/src and packages/shared/src (768-dim
//    loopback hashed word/bigram embeddings, not a neural model); a scripted model calls CodeMap search.
// Run: lane.sh app <who> -- node --import tsx tests/native-cosine-callers.row2836.electron.mjs  (receipt: ORVLET_TEST_OUT_DIR/callers-run.json)
// Needs the CLIP folder: ORVLET_ROW1638_CLIP (or ORVLET_LOCAL_MODELS_DIR/openai--clip-vit-base-patch32).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { createKnowledgeService } from "../packages/services/src/knowledge/knowledgeService.ts";
import { createKnowledgeStore } from "../packages/services/src/knowledge/knowledgeStore.ts";

const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || "/tmp/orvlet-row2836-callers";
await mkdir(output, { recursive: true });
const clipDir =
  process.env.ORVLET_ROW1638_CLIP ||
  (process.env.ORVLET_LOCAL_MODELS_DIR ? join(process.env.ORVLET_LOCAL_MODELS_DIR, "openai--clip-vit-base-patch32") : "");
assert.ok((await stat(join(clipDir, "model.safetensors"))).isFile(), "CLIP model folder is on the external drive");
const DIM = 768;
const report = { row: 2836, part: "local-file search and code map callers", startedAt: new Date().toISOString(), checks: [], errors: [], phases: {} };
const until = async (read, label, timeout = 60_000) => {
  const end = Date.now() + timeout;
  for (;;) { const v = await read(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 400)); }
};

function hashEmbed(text) {
  const vector = new Float32Array(DIM);
  const words = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/gu) ?? [];
  const add = (token, weight) => {
    let h = 2166136261;
    for (let i = 0; i < token.length; i += 1) { h ^= token.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    vector[h % DIM] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  words.forEach((word, i) => { add(word, 1); if (i > 0) add(`${words[i - 1]} ${word}`, 0.7); });
  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vector, (v) => v / norm);
}
const embedServer = createServer((request, response) => {
  let body = "";
  request.on("data", (c) => (body += c));
  request.on("end", () => {
    const parsed = JSON.parse(body);
    const input = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: hashEmbed(String(text)) })), model: parsed.model }));
  });
});
await new Promise((resolve) => embedServer.listen(0, "127.0.0.1", resolve));
const embedPort = embedServer.address().port;

const FILE_QUERIES = ["a screenshot of the settings window", "dark user interface with a sidebar", "a chart or graph", "an app icon or logo", "a page of text", "a diagram with arrows and boxes"];
const CODE_QUERIES = ["native cosine helper top-k scoring", "knowledge collection embeddings reindex", "local file search indexing a folder", "workspace identity remote session routing"];
const NATIVE_ON = { ORVLET_COSINE_NATIVE_MIN_ELEMENTS: "0" };
const NATIVE_OFF = { ORVLET_COSINE_NATIVE_MIN_ELEMENTS: "100000000000" };

let handler = async () => ({ text: "Fixture title" });
const model = await startScriptedModel((text, body, offersTools) => handler(text, body, offersTools));

async function psTable() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 64 << 20 }).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], command: m[3] }));
}

async function phase(name, fixture, extraEnv, first, library) {
  const answers = [];
  const sent = [];
  handler = async (text, body, offersTools) => {
    if (!offersTools) return { text: "Code map search" };
    const results = (body.messages ?? []).filter((m) => m.role === "tool");
    while (answers.length < results.length) answers.push({ at: Date.now(), text: typeof results[answers.length].content === "string" ? results[answers.length].content : JSON.stringify(results[answers.length].content) });
    if (sent.length < CODE_QUERIES.length) {
      sent.push(Date.now());
      return { toolCall: { id: `cm-${sent.length}`, name: "CodeMap", arguments: { action: "search", query: CODE_QUERIES[sent.length - 1], limit: 10 } } };
    }
    return { text: "Code map searches done." };
  };
  const out = { name, files: [], code: [], hostLog: { files: [], code: [] }, setup: {} };
  let desktop;
  try {
    desktop = await launchDesktop({ modelPort: model.port, name: `row2836c-${name}`, reuseFixture: fixture, watchdogMs: 1_500_000, launchTimeoutMs: 120_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ...extraEnv } });
    const { page } = desktop;
    page.setDefaultTimeout(30_000);
    const nativeLines = () => desktop.logs.join("").split("\n").filter((l) => /native-cosine/u.test(l)).map((l) => l.slice(0, 300));
    const settings = async (section) => {
      await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
      await page.getByText("Back to workspace", { exact: true }).waitFor({ timeout: 15_000 });
      await page.getByRole("button", { name: section, exact: true }).first().click();
    };
    const back = async () => { await page.getByText("Back to workspace", { exact: true }).click(); await page.getByTestId("v4-composer-input").waitFor({ timeout: 15_000 }); };

    if (first) {
      await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
      await page.getByTestId("settings-section-nav-modelLibrary").click();
      const use = page.getByTestId("model-library-use-for-embeddings").first();
      await use.waitFor({ timeout: 120_000 });
      await use.click();
      await until(async () => (await use.getAttribute("aria-pressed")) === "true", "CLIP used for embeddings", 60_000);
      await page.getByTestId("settings-back-button").click();
      // Code map: build, then embeddings from the Knowledge provider (the loopback hashed embedder).
      await settings("Code map");
      await page.getByRole("button", { name: /^(Build code map|Refresh)$/u }).first().click();
      out.setup.codeMapStatus = await until(async () => { const t = await page.locator("[data-testid=settings-code-map]").innerText(); return /Built[\s\S]*?[\d,]+ files/u.test(t) ? t : false; }, "code map built", 300_000);
      const embed = page.getByRole("button", { name: "Build embeddings", exact: true });
      await embed.waitFor();
      await embed.click();
      out.setup.embeddingsStatus = await until(async () => { const t = await page.locator("[data-testid=settings-code-map]").innerText(); const m = /([\d,]+) of ([\d,]+) passages have embeddings/u.exec(t); return m && m[1] === m[2] && m[1] !== "0" ? m[0] : false; }, "embeddings built", 900_000);
      await page.screenshot({ path: join(output, "code-map-settings.png") });
      await back();
    }

    // ---- Local file search through the dialog ----
    await page.keyboard.press("Meta+k");
    await page.keyboard.type("Search files on this Mac");
    await page.getByText("Search files on this Mac…").first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Enter");
    const dialog = page.getByTestId("local-file-search-dialog");
    await dialog.waitFor({ timeout: 20_000 });
    if (first) {
      await dialog.getByTestId("local-search-folder").fill(library);
      await dialog.getByTestId("local-search-add-folder").click();
      await until(async () => (await dialog.locator("[data-local-search-folder]").count()) === 1, "folder added");
      await dialog.getByTestId("local-search-enabled").click();
    }
    const status = dialog.getByTestId("local-search-status");
    out.setup.fileStatus = await until(async () => {
      const text = await status.innerText();
      const meaning = /(\d+) with meaning/u.exec(text);
      return (await status.getAttribute("data-indexing")) === "false" && meaning && Number(meaning[1]) >= 50 && !/unavailable/u.test(text) ? text : false;
    }, "files indexed with meaning", 900_000);
    const before = nativeLines().length;
    for (const query of FILE_QUERIES) {
      const started = Date.now();
      await dialog.getByTestId("local-search-query").fill(query);
      await dialog.getByTestId("local-search-submit").click();
      await dialog.getByTestId("local-search-results").waitFor();
      const rows = dialog.locator("[data-local-search-result]");
      await until(async () => (await rows.count()) >= 1, `results for ${query}`, 120_000);
      await new Promise((r) => setTimeout(r, 400));
      const ms = Date.now() - started;
      const names = await rows.evaluateAll((els) => els.map((el) => [el.getAttribute("data-local-search-result"), el.getAttribute("data-matched-by"), el.textContent?.replace(/\s+/gu, " ").slice(0, 160)]));
      out.files.push({ query, ms, count: names.length, results: names });
    }
    await page.screenshot({ path: join(output, `local-search-${name}.png`) });
    await page.keyboard.press("Escape");
    await new Promise((r) => setTimeout(r, 1_000));
    out.hostLog.files = nativeLines().slice(before).concat(nativeLines().slice(0, before)).filter((l) => /dim.{0,6}512/u.test(l));

    // ---- Code map search through the agent ----
    const beforeCode = nativeLines().length;
    const composer = page.getByTestId("v4-composer-input");
    await composer.waitFor({ timeout: 20_000 });
    await composer.click();
    await composer.fill("Search the code map for several topics.");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-timeline").getByText("Code map searches done.").first().waitFor({ timeout: 300_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
    out.code = CODE_QUERIES.map((query, i) => ({ query, roundTripMs: answers[i] && sent[i] ? answers[i].at - sent[i] : null, text: answers[i]?.text ?? "" }));
    out.hostLog.code = nativeLines().filter((l) => /dim.{0,6}768/u.test(l));
    out.hostLogAll = nativeLines();
    void beforeCode;

    // ---- process tree ----
    const rootPid = desktop.app.process().pid;
    const rows = await psTable();
    const inTree = new Set([rootPid]);
    for (let grew = true; grew;) { grew = false; for (const r of rows) if (!inTree.has(r.pid) && inTree.has(r.ppid)) { inTree.add(r.pid); grew = true; } }
    out.helperPids = rows.filter((r) => inTree.has(r.pid) && /orvlet-cosine-topk/u.test(r.command)).map((r) => ({ pid: r.pid, command: r.command.slice(0, 120).replace(process.cwd(), "<worktree>") }));
    out.envCarriers = [];
    for (const r of rows.filter((x) => inTree.has(x.pid))) {
      const env = await run("ps", ["-ww", "-E", "-p", String(r.pid), "-o", "command="], { maxBuffer: 16 << 20 }).then((v) => v.stdout, () => "");
      if (/ORVLET_COSINE_TOPK_HELPER_PATH=/u.test(env)) out.envCarriers.push({ pid: r.pid, command: r.command.slice(0, 80).replace(process.cwd(), "<worktree>") });
    }
    assert.deepEqual(desktop.pageErrors, []);
  } catch (error) {
    out.failure = { requests: model.requests.map((r) => ({ offersTools: r.offersTools, text: r.text.slice(-300) })).slice(-3), body: await desktop?.page.locator("body").innerText().then((t) => t.slice(0, 1500)).catch(() => ""), sent: sent.length, answers: answers.length };
    await desktop?.page.screenshot({ path: join(output, `failure-${name}.png`) }).catch(() => {});
    report.phaseFailure = out;
    throw error;
  } finally {
    if (desktop) await desktop.close();
  }
  return out;
}

try {
  const fixture = await createAcpHome(model.port);
  // Provider: the Full prompt profile offers the CodeMap tool (the Compact profile for local endpoints leaves it out).
  const providerPath = fixture.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE;
  const provider = JSON.parse(await readFile(providerPath, "utf8"));
  provider.config.modelConfigRules.providerModelRules.push({ providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full" } } });
  await writeFile(providerPath, JSON.stringify(provider));
  await mkdir(join(fixture.home, ".orvlet/cli"), { recursive: true });
  await writeFile(join(fixture.home, ".orvlet/cli/folder-trust.json"), JSON.stringify({ version: 1, migrated: true, folders: { [fixture.workspace]: { decision: "trusted", decidedAt: Date.now(), source: "settings" } } }));
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
      browserUseChromeEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      orvletModelLibraryFolders: [{ id: "clip", path: clipDir }],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  // Code corpus: this repository's services and shared sources inside the workspace.
  await cp(join(process.cwd(), "packages/services/src"), join(fixture.workspace, "services-src"), { recursive: true });
  await cp(join(process.cwd(), "packages/shared/src"), join(fixture.workspace, "shared-src"), { recursive: true });
  // Embeddings provider for the Code map: the loopback hashed embedder, configured in the app's own Knowledge store.
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(fixture.home, ".orvlet/v2/knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch, resolvePdfExtractor: async () => undefined,
  });
  await service.setEmbeddingConfig({ config: { baseUrl: `http://127.0.0.1:${embedPort}/v1`, model: "hashed-768" } });
  service.disposeAll();
  // Image corpus: up to 150 of this repository's tracked PNG/JPG files (8 KB to 400 KB), copied so names stay unique.
  const { stdout: listed } = await run("git", ["ls-files", "*.png", "*.jpg", "*.jpeg"], { maxBuffer: 16 << 20 });
  const library = join(fixture.home, "library");
  await mkdir(library, { recursive: true });
  let copied = 0;
  for (const file of listed.split("\n").filter(Boolean)) {
    if (copied >= 150) break;
    const info = await stat(file).catch(() => null);
    if (!info || info.size < 8_000 || info.size > 400_000 || /receipts|scratch/u.test(file)) continue;
    await copyFile(file, join(library, `${String(copied).padStart(3, "0")}-${basename(file)}`));
    copied += 1;
  }
  report.corpus = { images: copied, codeDirs: ["packages/services/src", "packages/shared/src"], embedder: "loopback hashed word+bigram vectors, 768-dim (code map); CLIP ViT-B/32 on the Orvlet Engine, 512-dim (files)" };
  assert.ok(copied >= 50, `at least 50 images copied: ${copied}`);

  report.phases.native = await phase("native", fixture, NATIVE_ON, true, library);
  report.phases.js = await phase("js", fixture, NATIVE_OFF, false, library);
  const native = report.phases.native;
  const js = report.phases.js;

  assert.ok(native.envCarriers.length > 0, "ORVLET_COSINE_TOPK_HELPER_PATH is in an app process environment");
  assert.ok(native.helperPids.length > 0, `orvlet-cosine-topk is running under the app: ${JSON.stringify(native.helperPids)}`);
  assert.equal(js.helperPids.length, 0, "no helper process in the forced-JS phase");
  report.checks.push({ name: "helper env reached the Host and the helper process ran under the app (native phase only)", carriers: native.envCarriers.length, pids: native.helperPids.length });
  const fileLines = native.hostLog.files.filter((l) => /Native cosine scores answered/u.test(l));
  const codeLines = native.hostLog.code.filter((l) => /Native cosine scores answered/u.test(l));
  assert.ok(fileLines.length >= 1, `Host log: native scores answered for the 512-dim file vectors: ${JSON.stringify(native.hostLogAll.slice(0, 6))}`);
  assert.ok(codeLines.length >= 1, `Host log: native scores answered for the 768-dim code map vectors: ${JSON.stringify(native.hostLogAll.slice(0, 6))}`);
  report.checks.push({ name: "Host log shows native scoring answers for BOTH callers (local file 512-dim CLIP; code map 768-dim)", files: fileLines.length, codeMap: codeLines.length, sample: [fileLines[0], codeLines[0]] });
  assert.equal(js.hostLog.files.filter((l) => /Native cosine scores answered/u.test(l)).length + js.hostLog.code.filter((l) => /Native cosine scores answered/u.test(l)).length, 0, "no native answers in the JS phase");

  for (let i = 0; i < FILE_QUERIES.length; i += 1) {
    const a = native.files[i].results.map((r) => `${r[0]}|${r[1]}`);
    const b = js.files[i].results.map((r) => `${r[0]}|${r[1]}`);
    assert.ok(a.length > 0, `file query ${i} returned results`);
    assert.deepEqual(a, b, `local file search: same results in the same order for "${FILE_QUERIES[i]}"`);
  }
  report.checks.push({ name: "local file search: native and JS phases return identical ordered results (names and match kind)", queries: FILE_QUERIES.length, resultCounts: native.files.map((f) => f.count) });
  const passages = (text) => [...text.matchAll(/(\S+\.\w+):(\d+)/gu)].map((m) => `${m[1]}:${m[2]}`);
  for (let i = 0; i < CODE_QUERIES.length; i += 1) {
    assert.ok(native.code[i].text.length > 40, `code map answered query ${i}: ${native.code[i].text.slice(0, 200)}`);
    assert.equal(native.code[i].text.replace(/\s+/gu, " "), js.code[i].text.replace(/\s+/gu, " "), `code map: identical search answer for "${CODE_QUERIES[i]}"`);
  }
  report.checks.push({ name: "code map search: native and JS phases return identical answers (full tool result text)", queries: CODE_QUERIES.length, passagesSample: passages(native.code[0].text).slice(0, 5) });
  const med = (xs) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  report.summary = {
    localFileQueryMs: { native: native.files.map((f) => f.ms), js: js.files.map((f) => f.ms), nativeMedian: med(native.files.map((f) => f.ms)), jsMedian: med(js.files.map((f) => f.ms)), note: "dialog submit to rendered rows, includes CLIP query embedding on the Engine" },
    codeMapRoundTripMs: { native: native.code.map((c) => c.roundTripMs), js: js.code.map((c) => c.roundTripMs), nativeMedian: med(native.code.map((c) => c.roundTripMs)), jsMedian: med(js.code.map((c) => c.roundTripMs)) },
  };
  for (const p of [native, js]) for (const c of p.code) c.text = `${c.text.length} chars; ${c.text.slice(0, 200)}`;
} catch (error) {
  report.errors.push(error.stack || String(error));
} finally {
  embedServer.close();
  model.close();
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "callers-run.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
