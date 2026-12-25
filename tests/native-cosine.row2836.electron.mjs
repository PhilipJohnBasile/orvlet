// Row 2836 (specs/native-cosine-topk-row2836.md): the built app scores a real knowledge collection through the native cosine helper.
// The collection is built from this repository's specs/*.md (>= 6000 chunks) with a loopback OpenAI-compatible embeddings
// server (768-dim hashed word/bigram vectors; NOT a neural model, none is served locally here). A scripted model calls
// KnowledgeSearch repeatedly in one task. Phase A: default Host (helper env set by Main). Phase B: native path forced off with
// ORVLET_COSINE_NATIVE_MIN_ELEMENTS. Same queries, same ids and scores required; Host log lines carry the per-query milliseconds.
// Run: lane.sh app <who> -- node --import tsx tests/native-cosine.row2836.electron.mjs  (receipt: ORVLET_TEST_OUT_DIR/app-run.json)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { createKnowledgeService } from "../packages/services/src/knowledge/knowledgeService.ts";
import { createKnowledgeStore } from "../packages/services/src/knowledge/knowledgeStore.ts";

const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || "/tmp/orvlet-row2836";
await mkdir(output, { recursive: true });
const DIM = 768;
const report = { row: 2836, startedAt: new Date().toISOString(), dim: DIM, embedder: "loopback hashed word+bigram vectors (not a neural model)", checks: [], errors: [], phases: {} };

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

const QUERIES = [
  "how does the fixture queue run real app proofs",
  "native image helper vImage resize compress",
  "cosine similarity top-k Accelerate Metal helper",
  "tool approvals permission prompt",
  "workspace identity remote session reconnection",
  "knowledge collection embeddings reindex",
  "resident memory footprint idle",
  "session drag reference composer",
];
const NATIVE_OFF = { ORVLET_COSINE_NATIVE_MIN_ELEMENTS: "100000000000" };

let handler = async () => ({ text: "Fixture title" });
const sharedModel = await startScriptedModel((text, body, offersTools) => handler(text, body, offersTools));

async function phase(name, fixture, extraEnv) {
  let step = 0;
  const sent = [];
  const answers = [];
  const model = sharedModel;
  handler = (async (text, body, offersTools) => { try {
    if (!offersTools) return { text: "Knowledge search" };
    const tools = (body.tools ?? []).map((tool) => tool.function?.name);
    report.toolsOffered ??= tools;
    const results = (body.messages ?? []).filter((m) => m.role === "tool");
    while (answers.length < results.length) {
      const m = results[answers.length];
      let parsed = null;
      try { parsed = JSON.parse(typeof m.content === "string" ? m.content : JSON.stringify(m.content)); } catch { /* keep the raw text */ }
      answers.push({ at: Date.now(), raw: parsed ? undefined : (typeof m.content === "string" ? m.content : JSON.stringify(m.content)), parsed });
    }
    if (step < QUERIES.length) {
      sent.push(Date.now());
      return { toolCall: { id: `ks-${step + 1}`, name: "KnowledgeSearch", arguments: { query: QUERIES[step++], limit: 10 } } };
    }
    return { text: "Knowledge searches done." };
  } catch (error) { report.respondError = error.stack || String(error); return { text: "Knowledge searches done." }; } });
  let desktop;
  const out = { name, queries: [], helperPids: [] };
  try {
    desktop = await launchDesktop({ modelPort: sharedModel.port, name: `row2836-${name}`, reuseFixture: fixture, watchdogMs: 700_000, launchTimeoutMs: 120_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ...extraEnv } });
    const { page } = desktop;
    const input = page.getByTestId("v4-composer-input");
    await input.click();
    await input.fill("Search my knowledge collections for several topics.");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-timeline").getByText("Knowledge searches done.").first().waitFor({ timeout: 300_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
    const rootPid = desktop.app.process().pid;
    const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 64 << 20 });
    const rows = stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], command: m[3] }));
    const inTree = new Set([rootPid]);
    for (let grew = true; grew;) { grew = false; for (const r of rows) if (!inTree.has(r.pid) && inTree.has(r.ppid)) { inTree.add(r.pid); grew = true; } }
    out.helperPids = rows.filter((r) => inTree.has(r.pid) && /orvlet-cosine-topk/u.test(r.command)).map((r) => ({ pid: r.pid, command: r.command.slice(0, 120) }));
    out.envCarriers = [];
    for (const r of rows.filter((x) => inTree.has(x.pid))) {
      const env = await run("ps", ["-ww", "-E", "-p", String(r.pid), "-o", "command="], { maxBuffer: 16 << 20 }).then((v) => v.stdout, () => "");
      const match = /ORVLET_COSINE_TOPK_HELPER_PATH=(\S+)/u.exec(env);
      if (match) out.envCarriers.push({ pid: r.pid, command: r.command.slice(0, 80), helper: match[1] });
    }
    out.queries = QUERIES.map((query, i) => ({
      query,
      roundTripMs: answers[i] && sent[i] ? answers[i].at - sent[i] : null,
      results: [...String(answers[i]?.raw ?? "").matchAll(/\[(\d+)\] (\S+), lines (\d+)\S(\d+)/gu)].map((m) => ({ path: m[2].split("/").slice(-1)[0], startLine: Number(m[3]), score: 0 })),
      method: /keyword and semantic/u.test(answers[i]?.raw ?? "") ? "hybrid" : null,
      status: null,
      note: String(answers[i]?.raw ?? "").slice(0, 160),
    }));
    assert.deepEqual(desktop.pageErrors, []);
  } catch (error) {
    out.failure = { requests: model.requests.map((r) => ({ offersTools: r.offersTools, text: r.text.slice(-300) })).slice(-4), body: await desktop.page.locator("body").innerText().then((t) => t.slice(0, 1500)).catch(() => ""), sent: sent.length, answers: answers.length };
    await desktop.page.screenshot({ path: join(output, `failure-${name}.png`) }).catch(() => {});
    report.phaseFailure = out;
    throw error;
  } finally {
    if (desktop) {
      out.hostLog = desktop.logs.join("").split("\n").filter((l) => /native-cosine/u.test(l)).map((l) => l.slice(0, 300));
      await desktop.close();
    }
  }
  return out;
}

let corpusDir;
try {
  corpusDir = await mkdtemp(join(tmpdir(), "orvlet-row2836-corpus-"));
  await cp(join(process.cwd(), "specs"), corpusDir, { recursive: true });
  const fixture = await createAcpHome(sharedModel.port);
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
      browserUseChromeEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  // Build the collection with the real knowledge service into the app's own store, then let the app open it.
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(fixture.home, ".orvlet/v2/knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch,
    resolvePdfExtractor: async () => undefined,
  });
  await service.setEmbeddingConfig({ config: { baseUrl: `http://127.0.0.1:${embedPort}/v1`, model: "hashed-768" } });
  const created = await service.createCollection({ name: "Orvlet specs", description: "specs/*.md of this repository", scope: "global", workspace: null });
  const t0 = Date.now();
  await service.addSources({ id: created.id, paths: [corpusDir] });
  await service.whenIdle();
  const listing = await service.listCollections({ workspace: null });
  const view = listing.collections.find((c) => c.id === created.id);
  report.collection = { id: created.id, state: view?.state, stats: view?.stats, error: view?.error ?? view?.embeddingError, sources: view?.sources?.length, indexMs: Date.now() - t0, skipped: view?.skipped?.length, limitReached: view?.limitReached };
  service.disposeAll();
  const chunkCount = Number(view?.stats?.embeddedChunks ?? 0);
  report.chunkCount = chunkCount;
  assert.ok(chunkCount >= 6000, `the collection holds at least 6000 embedded chunks: ${JSON.stringify(report.collection)}`);
  report.checks.push({ name: "collection of >= 6000 chunks built from specs/*.md", chunkCount });

  report.phases.native = await phase("native", fixture, {});
  report.phases.js = await phase("js", fixture, NATIVE_OFF);

  const native = report.phases.native;
  const js = report.phases.js;
  assert.ok(native.envCarriers.length > 0, "ORVLET_COSINE_TOPK_HELPER_PATH is in a Host process environment");
  report.checks.push({ name: "ORVLET_COSINE_TOPK_HELPER_PATH reached the Host", carriers: native.envCarriers.length });
  assert.ok(native.helperPids.length > 0, `the cosine helper process is running under the app after the searches: ${JSON.stringify(native.helperPids)}`);
  report.checks.push({ name: "the orvlet-cosine-topk process was spawned by the app Host", pids: native.helperPids.length });
  assert.equal(js.helperPids.length, 0, "no helper process in the forced-JS phase");
  const nativeLines = native.hostLog.filter((l) => /Native cosine scores answered/u.test(l));
  assert.ok(nativeLines.length >= 1, `Host log shows native scoring answers: ${JSON.stringify(native.hostLog.slice(0, 5))}`);
  report.checks.push({ name: "Host log: native scores answered", count: nativeLines.length });
  let compared = 0;
  for (let i = 0; i < QUERIES.length; i += 1) {
    const a = native.queries[i].results;
    const b = js.queries[i].results;
    assert.ok(a.length > 0, `query ${i} returned results: ${JSON.stringify(native.queries[i])}`);
    assert.deepEqual(a.map((r) => `${r.path}:${r.startLine}`), b.map((r) => `${r.path}:${r.startLine}`), `same results in the same order for query ${i}`);
    a.forEach((r, k) => assert.ok(Math.abs(r.score - b[k].score) < 1e-4, `score ${r.score} vs ${b[k].score}`));
    compared += 1;
  }
  report.checks.push({ name: "native and JS phases return identical results in identical order (scores within 1e-4)", queries: compared });
  const med = (xs) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  report.summary = {
    nativeRoundTripMsSecondOnward: native.queries.slice(1).map((q) => q.roundTripMs),
    jsRoundTripMsSecondOnward: js.queries.slice(1).map((q) => q.roundTripMs),
    nativeMedianMs: med(native.queries.slice(1).map((q) => q.roundTripMs)),
    jsMedianMs: med(js.queries.slice(1).map((q) => q.roundTripMs)),
    firstQueryMs: { native: native.queries[0].roundTripMs, js: js.queries[0].roundTripMs },
  };
} catch (error) {
  report.errors.push(error.stack || String(error));
} finally {
  embedServer.close();
  sharedModel.close();
  if (corpusDir) await rm(corpusDir, { recursive: true, force: true });
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "app-run.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
