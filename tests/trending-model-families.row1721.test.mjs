// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import test from "node:test";
import { createHash } from "node:crypto";
import { parseIdentityMetadata, identityDeclarations } from "../scripts/family-matrix/trending-identity.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const snapshotScript = resolve(process.env.WATCH_SNAPSHOT_SCRIPT ?? "scripts/trending-model-families.mjs");
const coverageScript = resolve(process.env.WATCH_COVERAGE_SCRIPT ?? "scripts/family-matrix/trending-coverage.mjs");
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "watch-1721-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, "metadata.mjs");
  writeFileSync(preload, `
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [process.env.WATCH_DATE])); } };
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith("https://huggingface.co/api/models?")) throw new Error("Unexpected network endpoint");
  if (!options.signal) throw new Error("Metadata request needs timeout");
  return { ok: true, json: async () => process.env.WATCH_BAD ? {} : [
    {id: process.env.WATCH_REPO ?? "Qwen/current", config:{model_type:"qwen3"}, safetensors:{total:1000000000}, gated:"manual"},
    {id:"unknown/model", config:{model_type:"unknown"}},
    {id:"huge/model", config:{model_type:"huge"}, safetensors:{total:1000000000000}}
  ] };
};`);
  const run = (script, args, env = {}) => spawnSync(process.execPath, ["--import", preload, script, ...args], {
    encoding: "utf8", env: { ...process.env, WATCH_DATE: "2026-11-17T12:00:00Z", ...env }, timeout: 15_000,
  });
  const snap = (args, env) => run(snapshotScript, [...args, "--no-engine-binary", "--no-quant-lookup"], env);
  return { dir, run, snap, preload };
}
test("daily snapshot preserves same-day bytes, selects newest older day, diffs exact repos and force refreshes", (t) => {
  const { dir, snap } = setup(t);
  const daily = join(dir, "daily");
  let result = snap(["--daily", daily], { WATCH_DATE: "2026-11-16T12:00:00Z", WATCH_REPO: "Qwen/previous" });
  assert.equal(result.status, 0, result.stderr);
  result = snap(["--daily", daily]);
  assert.equal(result.status, 0, result.stderr);
  const path = join(daily, "trending-top100-20261117.json");
  const bytes = readFileSync(path, "utf8");
  const current = JSON.parse(bytes);
  assert.equal(current.sampling.familyRankingEstablished, false);
  assert.equal(current.sampling.pageSize, 100);
  assert.equal(current.families.find((f) => f.family === "architecture:unknown").unknownFitRepos, 1);
  assert.equal(current.pipelines.global[0].gated, true);
  assert.deepEqual(current.diff.newRepos, ["Qwen/current"]);
  assert.deepEqual(current.diff.droppedRepos, ["Qwen/previous"]);
  assert.equal(current.diff.previousTakenAt, "2026-11-16T12:00:00.000Z");
  assert.equal(snap(["--daily", daily], { WATCH_BAD: "1" }).status, 0);
  assert.equal(readFileSync(path, "utf8"), bytes);
  result = snap(["--daily", daily, "--force"], { WATCH_REPO: "Qwen/refreshed" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path)).diff.newRepos, ["Qwen/refreshed"]);
});
test("bad arguments, absent previous and invalid metadata fail without a false snapshot", (t) => {
  const { dir, snap } = setup(t);
  for (const args of [["--limit", "NaN"], ["--limit", "1.5"], ["--memory-gb", "-1"], ["--memory-gb", "Infinity"], ["--previous", join(dir, "absent.json")], ["--wrong", "x"]]) {
    const result = snap(["--out", join(dir, "bad.json"), ...args]);
    assert.notEqual(result.status, 0, JSON.stringify(args));
  }
  assert.notEqual(snap(["--out", join(dir, "bad.json")], { WATCH_BAD: "1" }).status, 0);
});
test("coverage preserves unknowns, finds current receipts and never converts HAVE or missing evidence into refusal", (t) => {
  const { dir, run, snap } = setup(t);
  const snapshot = join(dir, "snapshot.json");
  assert.equal(snap(["--out", snapshot]).status, 0);
  const receipts = join(dir, "receipts");
  for (const [name, verdict] of [["row2907-20261109-d-family", "HAVE"], ["row2907-20261117-current", "PARTIAL"]]) {
    mkdirSync(join(receipts, name), { recursive: true });
    writeFileSync(join(receipts, name, "verdict.json"), JSON.stringify({ verdict }));
  }
  const json = join(dir, "coverage.json");
  const result = run(coverageScript, ["--snapshot", snapshot, "--receipts", receipts, "--json", json]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(readFileSync(json));
  assert.equal(report.covered, 0);
  assert.equal(report.unresolved, 2);
  assert.equal(report.estimatedNonFitting, 1);
  const qwen = report.families.find((f) => f.family === "Qwen");
  assert.equal(qwen.status, "proof required");
  assert.equal(qwen.verdicts.length, 2);
  assert.equal(qwen.verdicts[1].verdict, "PARTIAL");
  assert.deepEqual(qwen.fittingRepos.map((r) => r.repo), ["Qwen/current"]);
  const unknown = report.families.find((f) => f.family === "architecture:unknown");
  assert.equal(unknown.status, "proof required");
  assert.equal(unknown.unknownFitRows, 1);
  assert.match(result.stdout, /Original criterion NOT PROVEN/u);
});
test("coverage requires selected snapshot, handles legacy unknown counts and escapes public table metadata", (t) => {
  const { dir, run, snap } = setup(t);
  assert.notEqual(run(coverageScript, []).status, 0);
  const snapshot = join(dir, "snapshot.json");
  assert.equal(snap(["--out", snapshot]).status, 0);
  const data = JSON.parse(readFileSync(snapshot));
  for (const family of data.families) delete family.unknownFitRepos;
  data.families[0].family = "public|<name>\nline";
  for (const rows of Object.values(data.pipelines)) rows[0].family = data.families[0].family;
  writeFileSync(snapshot, JSON.stringify(data));
  const result = run(coverageScript, ["--snapshot", snapshot]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /public&#124;&lt;name> line/u);
  assert.match(result.stdout, /0 \/ 1 \/ 1/u);
});

function paginated(t, scenario) {
  const state = setup(t);
  const fixture = join(state.dir, "pages.json");
  writeFileSync(fixture, JSON.stringify(scenario));
  writeFileSync(state.preload, `
import fs from "node:fs";
const fixture = JSON.parse(fs.readFileSync(process.env.WATCH_PAGE_FIXTURE));
const detailAttempts = new Map();
globalThis.fetch = async (raw, options) => {
  if (process.env.WATCH_FORBID_HTTP) throw new Error("HTTP forbidden during replay");
  if (!options.signal || options.redirect !== "error") throw new Error("Missing metadata guard");
  const url = new URL(raw);
  if (url.origin !== "https://huggingface.co") throw new Error("Nonofficial HTTP attempted");
  fs.appendFileSync(process.env.WATCH_CALLS, raw+"\\n");
  if (url.pathname === "/api/models") {
    const page = Number(url.searchParams.get("cursor") ?? 0);
    const data = fixture.pages[page] ?? [];
    let link = null;
    if (page < fixture.pages.length - 1 || fixture.endless) {
      url.searchParams.set("cursor", String(page + 1));
      link = '<'+url.href+'>; rel="next"';
    }
    if (fixture.unsafe) link = '<https://example.com/models?cursor=1>; rel="next"';
    return {ok:true,status:200,headers:{get:()=>link},json:async()=>data};
  }
  const id = decodeURIComponent(url.pathname.slice("/api/models/".length));
  const detail = fixture.details?.[id];
  const attempt = (detailAttempts.get(id) ?? 0) + 1; detailAttempts.set(id, attempt);
  if (fixture.retryDetails && attempt === 1) return {ok:false,status:429,headers:{get:()=>null},json:async()=>({error:"rate limited"})};
  return {ok:Boolean(detail),status:detail?200:404,headers:{get:()=>null},json:async()=>detail??{error:"not available"}};
};`);
  const out = join(state.dir, "snapshot.json");
  const cache = join(state.dir, "cache");
  const calls = join(state.dir, "calls.txt");
  const invoke = (options = [], env = {}) => state.snap(["--out", out, "--cache", cache, ...options], {
    WATCH_PAGE_FIXTURE: fixture, WATCH_CALLS: calls, ...env,
  });
  return { ...state, out, cache, calls, invoke, read: () => JSON.parse(readFileSync(out, "utf8")) };
}
const model = (id, type, score = 1000) => ({ id, sha: "fixture-revision", trendingScore: score,
  config: { model_type: type }, safetensors: { total: 1_000_000_000 } });

test("declared architecture resolves missing ancestry without overriding conflicting lineage", (t) => {
  const own = { ...model("source/typed", "fixture_current", 10), cardData: { base_model: "private/unavailable" } };
  const state = paginated(t, { pages: [[own]] });
  assert.equal(state.invoke().status, 0);
  const row = state.read().pipelines.global[0];
  assert.equal(row.family, "architecture:fixture_current");
  assert.equal(row.familyIdentity.evidence[0].field, "config.model_type");
  assert.deepEqual(row.familyIdentity.unresolvedLineage.parents, ["private/unavailable"]);
  const conflict = paginated(t, { pages: [[model("source/other", "fixture_other", 11),
    { ...own, cardData: { base_model: ["source/other", "private/unavailable"] } }]] });
  assert.equal(conflict.invoke().status, 0);
  assert.equal(conflict.read().unresolvedIdentityRows[0].repo, own.id);
});

test("100 distinct families require 200 repositories; explicit derivatives do not inflate count; cached replay is exact", (t) => {
  const rows = Array.from({ length: 100 }, (_, i) => {
    const base = model(`official/base-${i}`, `fixture_arch_${i}`, 1000 - i);
    const derivative = { ...model(`quant/variant-${i}`, `invented_split_${i}`, 1000 - i), cardData: { base_model: base.id } };
    return [base, derivative];
  }).flat();
  const state = paginated(t, { pages: Array.from({ length: 4 }, (_, i) => rows.slice(i * 50, (i + 1) * 50)) });
  const result = state.invoke(["--limit", "50"]);
  assert.equal(result.status, 0, result.stderr);
  const snapshot = state.read();
  assert.equal(snapshot.families.length, 100);
  assert.equal(snapshot.intake.length, 200);
  assert.equal(snapshot.sampling.pages.length, 4);
  assert.equal(snapshot.sampling.familyRankingEstablished, true);
  assert.equal(snapshot.sampling.stopReason, "target identified");
  assert.equal(snapshot.families[99].family, "architecture:fixture_arch_99");
  assert.equal(snapshot.families[0].repos, 2);
  assert.deepEqual(snapshot.pipelines.global[1].familyIdentity.evidence[0].value, ["official/base-0"]);
  const calls = readFileSync(state.calls, "utf8");
  const replay = state.invoke(["--limit", "50", "--offline-cache"], { WATCH_FORBID_HTTP: "1" });
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(readFileSync(state.calls, "utf8"), calls);
  assert.deepEqual(state.read().families, snapshot.families);
  assert.equal(state.read().sampling.httpAttempts, 0);
});
test("terminal exhaustion, author-only identities, conflicting lineage and unknown GGUF names cannot manufacture families", (t) => {
  const a = model("source/a", "fixture_a", 20);
  const b = model("source/b", "fixture_b", 19);
  const state = paginated(t, { pages: [[a, b,
    { ...model("merge/blend", "fake_split", 18), cardData: { base_model: [a.id, b.id] } },
    { id: "author/name-is-not-family", trendingScore: 17 },
    { id: "quant/unknown", gguf: { architecture: "invented_alias", total: 100 }, trendingScore: 16 },
  ]] });
  assert.equal(state.invoke().status, 0);
  const snapshot = state.read();
  assert.equal(snapshot.families.length, 2);
  assert.equal(snapshot.unresolvedIdentityRows.length, 3);
  assert.equal(snapshot.sampling.endpointExhausted, true);
  assert.equal(snapshot.sampling.familyRankingEstablished, false);
  assert.equal(snapshot.sampling.nextURL, null);
});
test("page and HTTP bounds retain an unfinished next cursor, distinct from endpoint exhaustion", (t) => {
  const pages = Array.from({ length: 3 }, (_, i) => [model(`source/${i}`, `fixture_${i}`, 10 - i)]);
  const bounded = paginated(t, { pages });
  assert.equal(bounded.invoke(["--limit", "1", "--max-pages", "1"]).status, 0);
  assert.equal(bounded.read().sampling.stopReason, "page bound");
  assert.equal(bounded.read().sampling.pages.length, 1);
  assert.equal(bounded.read().sampling.endpointExhausted, false);
  assert.ok(bounded.read().sampling.nextURL);
  const budget = paginated(t, { pages });
  assert.equal(budget.invoke(["--limit", "1", "--max-requests", "1"]).status, 2);
  assert.equal(budget.read().sampling.httpAttempts, 1);
  assert.match(budget.read().sampling.intakeError, /budget 1/u);
  assert.equal(budget.read().sampling.endpointExhausted, false);
});
test("unsafe next links, score-order gaps and duplicate repos fail closed without false top100", (t) => {
  const unsafe = paginated(t, { pages: [[model("source/a", "fixture_a")]], unsafe: true });
  assert.equal(unsafe.invoke(["--families", "1"]).status, 2);
  assert.match(unsafe.read().sampling.intakeError, /Unsafe/u);
  const unordered = paginated(t, { pages: [[model("source/a", "fixture_a", 1), model("source/b", "fixture_b", 2)]] });
  assert.equal(unordered.invoke(["--families", "2"]).status, 0);
  assert.equal(unordered.read().sampling.orderVerified, false);
  assert.equal(unordered.read().sampling.familyRankingEstablished, false);
  const a = model("source/a", "fixture_a", 2);
  const duplicate = paginated(t, { pages: [[a], [a], [model("source/b", "fixture_b", 1)]] });
  assert.equal(duplicate.invoke(["--limit", "1", "--families", "2"]).status, 0);
  assert.equal(duplicate.read().intake.length, 2);
  assert.equal(duplicate.read().families.length, 2);
});
test("public detail metadata resolves fit without inferring size from repo names; cache tampering fails closed", (t) => {
  const raw = { id: "source/not-a-7B-size-proof", config: { model_type: "fixture_a" }, trendingScore: 10 };
  const state = paginated(t, { pages: [[raw]], details: { [raw.id]: { ...raw, safetensors: { total: 2_000_000_000 }, sha: "exact-detail-revision" } } });
  assert.equal(state.invoke().status, 0);
  const row = state.read().pipelines.global[0];
  assert.equal(row.parameters, 2_000_000_000);
  assert.equal(row.fits128GB4bit, true);
  assert.equal(row.parameterEvidence.field, "safetensors.total");
  assert.equal(row.parameterEvidence.revision, "exact-detail-revision");
  const cachePath = state.read().sampling.requests[0].path;
  const saved = JSON.parse(readFileSync(cachePath)); saved.body[0].id = "tampered/input";
  writeFileSync(cachePath, JSON.stringify(saved));
  assert.equal(state.invoke(["--offline-cache"], { WATCH_FORBID_HTTP: "1" }).status, 2);
  assert.match(state.read().sampling.intakeError, /integrity/u);
});
test("detail-discovered lineage and cycles cannot retain an inflated distinct count", (t) => {
  const a = model("source/a", "fixture_a", 10);
  const raw = { id: "quant/variant", config: { model_type: "invented_split" }, trendingScore: 9 };
  const state = paginated(t, { pages: [[a, raw]], details: { [raw.id]: {
    ...raw, cardData: { base_model: a.id }, safetensors: { total: 1000 },
  } } });
  assert.equal(state.invoke(["--families", "2"]).status, 0);
  assert.equal(state.read().families.length, 1);
  assert.equal(state.read().sampling.familyRankingEstablished, false);
  assert.match(state.read().sampling.stopReason, /lineage reduced/u);
  const cycle = paginated(t, { pages: [[
    { ...a, cardData: { base_model: "source/b" } },
    { ...model("source/b", "fixture_b", 9), cardData: { base_model: a.id } },
  ]] });
  assert.equal(cycle.invoke().status, 0);
  assert.equal(cycle.read().families.length, 0);
  assert.equal(cycle.read().unresolvedIdentityRows.length, 2);
});
test("detail lookups reserve the enumeration budget; substring brand collisions do not create aliases", (t) => {
  const state = paginated(t, { pages: [
    [{ id: "unresolved/first", trendingScore: 10 }],
    [model("source/laya", "laya", 9)],
  ] });
  assert.equal(state.invoke(["--limit", "1", "--max-pages", "2", "--max-requests", "2"]).status, 0);
  const snapshot = state.read();
  assert.equal(snapshot.sampling.pages.length, 2);
  assert.equal(snapshot.sampling.httpAttempts, 2);
  assert.equal(snapshot.sampling.endpointExhausted, true);
  assert.equal(snapshot.families[0].family, "architecture:laya");
  assert.equal(snapshot.unresolvedIdentityRows.length, 1);
});

test("P2 detail retry preserves enumeration page allowance on every HTTP attempt", (t) => {
  const unresolved = { id: "source/needs-detail", trendingScore: 10 };
  const state = paginated(t, { pages: [[unresolved], [model("source/second", "fixture_second", 9)]],
    retryDetails: true, details: { [unresolved.id]: model(unresolved.id, "fixture_detail", 10) } });
  const result = state.invoke(["--limit", "1", "--max-pages", "2", "--max-requests", "3"]);
  assert.equal(result.status, 0, result.stderr);
  const snapshot = state.read();
  assert.equal(snapshot.sampling.pages.length, 2);
  assert.equal(snapshot.sampling.httpAttempts, 3);
  assert.equal(snapshot.sampling.endpointExhausted, true);
  const calls = readFileSync(state.calls, "utf8").trim().split("\n");
  assert.equal(calls.filter((url) => url.includes("/api/models/source/needs-detail?")).length, 1);
  assert.ok(calls[2].includes("cursor=1"));
});
test("P2 completed parent details survive a later sparse list page; ranked fields stay list-owned", (t) => {
  const child = { ...model("quant/child", "wrong_child_type", 10), cardData: { base_model: "source/parent" } };
  const parentList = { id: "source/parent", sha: "sparse-list-revision", config: { model_type: "wrong_list_type" }, trendingScore: 9 };
  const detail = { ...model(parentList.id, "fixture_parent", 777), sha: "completed-detail-revision", safetensors: { total: 2_000_000_000 } };
  const state = paginated(t, { pages: [[child], [parentList]], details: { [parentList.id]: detail } });
  assert.equal(state.invoke(["--limit", "1"]).status, 0);
  const snapshot = state.read();
  const parent = snapshot.pipelines.global.find((row) => row.repo === parentList.id);
  assert.equal(parent.revision, detail.sha);
  assert.equal(parent.modelType, detail.config.model_type);
  assert.equal(parent.parameters, detail.safetensors.total);
  assert.equal(parent.parameterEvidence.revision, detail.sha);
  assert.equal(parent.familyIdentity.evidence[0].revision, detail.sha);
  assert.equal(parent.trendingScore, parentList.trendingScore);
  assert.equal(parent.rank, 2);
});

const pipelineModel = (id, value, score = 100) => ({ ...model(id, undefined, score),
  config: { diffusers: { _class_name: value } } });
test("exact pipeline classes inherit and group across vendors without conferring engine acceptance", (t) => {
  const base = pipelineModel("Qwen/image", "QwenImagePipeline", 10);
  const child = { ...pipelineModel("quant/child", "OtherPipeline", 9), cardData: { base_model: base.id } };
  const same = pipelineModel("unrelated/same", "QwenImagePipeline", 8);
  const text = { ...model("Qwen/text", "qwen3", 7), config: { model_type: "qwen3", diffusers: { _class_name: "QwenImagePipeline" } } };
  const video = pipelineModel("Qwen/video", "QwenVideoPipeline", 6);
  const state = paginated(t, { pages: [[base, child, same, text, video]] });
  assert.equal(state.invoke().status, 0);
  const snapshot = state.read();
  assert.deepEqual(snapshot.families.map((f) => f.family), ["pipeline:QwenImagePipeline", "Qwen", "pipeline:QwenVideoPipeline"]);
  assert.equal(snapshot.families[0].repos, 3);
  const rows = snapshot.pipelines.global;
  assert.equal(rows[1].familyIdentity.evidence[1].field, "config.diffusers._class_name");
  assert.equal(rows[1].familyIdentity.evidence[1].revision, "fixture-revision");
  assert.equal(rows[0].pipelineClass, "QwenImagePipeline");
  assert.equal(rows[0].engineArchitectureRegistered, undefined);
  assert.equal(rows[3].family, "Qwen");
  const out = join(state.dir, "pipeline-coverage.json");
  const report = spawnSync(process.execPath, [coverageScript, "--snapshot", state.out, "--json", out], { encoding: "utf8" });
  assert.equal(report.status, 0, report.stderr);
  const coverage = JSON.parse(readFileSync(out));
  assert.equal(coverage.originalCriterionProven, false);
  assert.equal(coverage.families[0].matrixFamily, null);
  assert.equal(coverage.families[0].registration.registered, 0);
  assert.equal(coverage.families[0].fittingRepos[1].familyIdentity.evidence[1].value, "QwenImagePipeline");
});
test("pipeline metadata cannot bypass conflicting, malformed, missing, cyclic or depth-bound lineage", (t) => {
  const a = pipelineModel("source/a", "FirstPipeline", 100);
  const b = pipelineModel("source/b", "SecondPipeline", 99);
  const blocked = [
    { ...pipelineModel("source/conflict", "OwnPipeline", 98), cardData: { base_model: [a.id, b.id] } },
    { ...pipelineModel("source/malformed", "OwnPipeline", 97), cardData: { base_model: [{}] } },
    { ...pipelineModel("source/missing", "OwnPipeline", 96), cardData: { base_model: "missing/parent" } },
    { ...pipelineModel("cycle/a", "OwnPipeline", 95), cardData: { base_model: "cycle/b" } },
    { ...pipelineModel("cycle/b", "OwnPipeline", 94), cardData: { base_model: "cycle/a" } },
    ...Array.from({ length: 5 }, (_, i) => ({ ...pipelineModel(`depth/${i}`, "FirstPipeline", 90-i),
      ...(i < 4 ? { cardData: { base_model: `depth/${i+1}` } } : {}) })),
  ];
  const state = paginated(t, { pages: [[a, b, ...blocked]] });
  assert.equal(state.invoke().status, 0);
  assert.deepEqual(state.read().unresolvedIdentityRows.map((r) => r.repo),
    ["source/conflict", "source/malformed", "source/missing", "cycle/a", "cycle/b", "depth/0"]);
});
test("pipeline class admission rejects nonidentifiers and preserves exact case and existing type", (t) => {
  const invalid = [null, "", " FluxPipeline", "FluxPipeline ", "a.b", "run instructions now", [], {}, 42, "x".repeat(129), "X\n"];
  const rows = invalid.map((value, i) => pipelineModel(`invalid/${i}`, value, 100-i));
  rows.push(pipelineModel("valid/upper", "FluxPipeline", 70), pipelineModel("valid/lower", "fluxPipeline", 69),
    { ...pipelineModel("invalid/type", "FluxPipeline", 68), config: { model_type: {}, diffusers: { _class_name: "FluxPipeline" } } });
  const state = paginated(t, { pages: [rows] });
  assert.equal(state.invoke().status, 0);
  assert.deepEqual(state.read().families.map((f) => f.family), ["pipeline:FluxPipeline", "pipeline:fluxPipeline"]);
  assert.equal(state.read().unresolvedIdentityRows.length, invalid.length+1);
});

const revision = "a".repeat(40);
const rawConfig = (repo, file, body, rev = revision) => {
  const content = JSON.stringify(body);
  return { repo, revision: rev, file, content, sha256: createHash("sha256").update(content).digest("hex"),
    url: `https://huggingface.co/${repo}/raw/${rev}/${file}` };
};
test("pinned root config supplements resolve inherited pipeline identity with exact raw evidence", (t) => {
  const base = { ...model("source/base", undefined, 10), sha: revision };
  const child = { ...model("source/child", undefined, 11), sha: revision, cardData: { base_model: base.id } };
  const typed = { ...model("source/typed", "qwen3", 9), sha: revision };
  const component = { ...model("source/component", undefined, 8), sha: revision };
  const mismatch = { ...model("source/mismatch", undefined, 7), sha: "b".repeat(40) };
  const conflict = { ...model("source/conflict", undefined, 6), sha: revision, cardData: { base_model: [base.id, typed.id] } };
  const records = [rawConfig(base.id, "model_index.json", { _class_name: "DeclaredPipeline" }),
    rawConfig(typed.id, "config.json", { model_type: "other" }),
    rawConfig(component.id, "config.json", { _class_name: "AutoencoderComponent" }),
    rawConfig(mismatch.id, "model_index.json", { _class_name: "WrongRevisionPipeline" }),
    rawConfig(conflict.id, "model_index.json", { _class_name: "OwnPipeline" })];
  const state = paginated(t, { pages: [[child, base, typed, component, mismatch, conflict]] });
  const input = join(state.dir, "identity.json"); writeFileSync(input, JSON.stringify(records));
  const result = state.invoke(["--identity-metadata", input]);
  assert.equal(result.status, 0, result.stderr);
  const snapshot = state.read();
  assert.deepEqual(snapshot.families.map(f => f.family), ["pipeline:DeclaredPipeline", "Qwen"]);
  assert.deepEqual(snapshot.unresolvedIdentityRows.map(r => r.repo), [component.id, mismatch.id, conflict.id]);
  const evidence = snapshot.pipelines.global[0].familyIdentity.evidence[1];
  assert.deepEqual(evidence, { repo: base.id, revision, field: "model_index.json._class_name",
    value: "DeclaredPipeline", url: records[0].url, sha256: records[0].sha256 });
});
test("pinned config parser refuses forged evidence and never treats component class as pipeline", () => {
  const digest = value => createHash("sha256").update(value).digest("hex");
  const valid = rawConfig("source/base", "config.json", { model_type: "explicit_type" });
  const supplements = parseIdentityMetadata([valid], digest);
  assert.equal(identityDeclarations({ id: valid.repo, sha: revision }, supplements).type, "explicit_type");
  assert.equal(identityDeclarations({ id: valid.repo, sha: revision }, supplements).typeEvidence.field, "config.json.model_type");
  for (const records of [null, Array(129).fill(valid), [valid, valid], [{ ...valid, sha256: "forged" }],
    [{ ...valid, revision: "main" }], [{ ...valid, url: "https://example.com/config.json" }],
    [rawConfig(valid.repo, "nested/config.json", {})], [rawConfig(valid.repo, "config.json", [])],
    [rawConfig(valid.repo, "config.json", { data: "x".repeat(524288) })]]) {
    assert.throws(() => parseIdentityMetadata(records, digest));
  }
});
