#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/* eslint-disable max-lines -- Keep the source fallback and snapshot CLI together in this script. */
//
// Snapshot of today's Hugging Face trending models, grouped into model families, with whether each
// fits this class of Mac (128 GB unified memory) at 4-bit and whether the checked-out Orvlet Engine
// registers its architecture. Re-run it to refresh the snapshot and print what changed since the
// previous one (specs/orvlet-engine-performance-qualification.md, "Popular-model coverage").
//
//   node scripts/trending-model-families.mjs --out <snapshot.json> [--previous <older.json>]
//     [--families 100] [--limit 100] [--max-pages 20] [--max-requests 120] [--cache <dir>] [--offline-cache]
//     [--memory-gb 128] [--no-quant-lookup] [--no-engine-binary] [--identity-metadata <json>]
//   node scripts/trending-model-families.mjs --daily <folder>   (one snapshot per date, diffed against the previous one)
//
// Reads only the public Hugging Face model API (no account, no token). Nothing is downloaded.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { declaredFamily, declaredPipelineFamily, missingAncestryAllows, parseIdentityMetadata, identityDeclarations, parametersOf } from "./family-matrix/trending-identity.mjs";

const args = new Map();
const flags = new Set();
for (let index = 2; index < process.argv.length; index++) {
  const key = process.argv[index].replace(/^--/u, "");
  if (["no-quant-lookup", "no-engine-binary", "offline-cache", "force"].includes(key)) {
    flags.add(key);
    // Preserve the documented legacy --force 1 spelling.
    if (key === "force" && process.argv[index + 1] === "1") index++;
  } else {
    if (!["daily", "out", "previous", "limit", "memory-gb", "families", "max-pages", "max-requests", "cache", "identity-metadata"].includes(key)) throw new Error(`Unknown option: --${key}`);
    const value = process.argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`--${key} requires a value`);
    args.set(key, value);
  }
}
const limit = Number(args.get("limit") ?? 100);
const memoryGB = Number(args.get("memory-gb") ?? 128);
const targetFamilies = Number(args.get("families") ?? 100);
const maxPages = Number(args.get("max-pages") ?? 20);
const maxRequests = Number(args.get("max-requests") ?? 120);
for (const [name, value, maximum] of [["families", targetFamilies, 1000], ["max-pages", maxPages, 100], ["max-requests", maxRequests, 1000]]) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`--${name} must be an integer in 1..${maximum}`);
}
if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("--limit must be a positive integer");
if (!Number.isFinite(memoryGB) || memoryGB <= 0) throw new Error("--memory-gb must be positive and finite");
// A requested comparison must never silently become a first snapshot.
if (args.has("previous") && !existsSync(args.get("previous"))) throw new Error("--previous snapshot does not exist");
// --daily <folder>: one snapshot per UTC date (trending-top100-YYYYMMDD.json), compared with the newest older snapshot in
// that folder. A second run on the same date keeps the day's snapshot (pass --force to take it again), so the command can
// be scheduled or re-run by hand without losing the day-to-day diff.
const daily = args.get("daily");
const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
if (daily) {
  mkdirSync(daily, { recursive: true });
  const dayFile = join(daily, `trending-top100-${today}.json`);
  if (existsSync(dayFile) && !flags.has("force")) {
    const kept = JSON.parse(readFileSync(dayFile, "utf8"));
    console.log(`snapshot for ${today} already taken at ${kept.takenAt}: ${dayFile} (use --force 1 to take it again)`);
    process.exit(0);
  }
  const older = readdirSync(daily).filter((name) => /^trending-top100-\d{8}\.json$/u.test(name) && name < `trending-top100-${today}.json`).sort();
  args.set("out", dayFile);
  if (!args.has("previous") && older.length) args.set("previous", join(daily, older.at(-1)));
}
const out = args.get("out");
if (!out) throw new Error("--out <file> or --daily <folder> is required");

const API = "https://huggingface.co/api/models";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const engineDir = join(repoRoot, "packages/desktop/native/orvlet-engine");

/// Model types the checked-out engine registers: the pinned mlx-swift-lm LLM/VLM factories plus the
/// engine's own registerModelType calls. Read from source so the answer follows the checkout.
function engineModelTypes() {
  const types = new Set();
  const candidates = [
    join(engineDir, ".build/checkouts/mlx-swift-lm/Libraries/MLXLLM/LLMModelFactory.swift"),
    join(engineDir, ".build/checkouts/mlx-swift-lm/Libraries/MLXVLM/VLMModelFactory.swift"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(/^\s*"([A-Za-z0-9_.-]+)":\s*(?:create\(|create\w+)/gmu)) types.add(match[1]);
  }
  const sources = join(engineDir, "Sources/OrvletEngine");
  const constants = new Map();
  const texts = readdirSync(sources).filter((name) => name.endsWith(".swift")).map((name) => readFileSync(join(sources, name), "utf8"));
  for (const text of texts) {
    if (!text.includes("modelType")) continue;
    collectModelTypeConstants(text, /static let modelType\s*:\s*StaticString\s*=\s*"/gu, '"', constants);
    collectModelTypeConstants(text, /static let modelTypes\s*:\s*Set<String>\s*=\s*\[/gu, "]", constants);
  }
  for (const text of texts) {
    for (const match of text.matchAll(/registerModelType\(\s*"([^"]+)"/gu)) types.add(match[1]);
    for (const match of text.matchAll(/registerModelType\(\s*(\w+)\.(\w*[Mm]odelType\w*)/gu)) if (constants.has(match[1])) types.add(constants.get(match[1]));
  }
  return { types, factoriesFound: candidates.filter(existsSync).length };
}

// Match the legacy fallback's earliest declaration followed by the next typed constant.
// Each match consumes both, including any intervening declarations.
function collectModelTypeConstants(text, header, terminator, constants) {
  const declaration = /(?:enum|struct|class|actor|extension)\s+(\w+)/u;
  const headers = text.matchAll(header);
  let next = headers.next();
  let start = 0;
  while (!next.done) {
    const brace = text.indexOf("{", start);
    if (brace === -1) break;
    const owner = declaration.exec(text.slice(start, brace));
    start = brace + 1;
    if (!owner) continue;

    while (!next.done && next.value.index < start) next = headers.next();
    while (!next.done) {
      const valueStart = next.value.index + next.value[0].length;
      const end = text.indexOf(terminator, valueStart);
      if (end === -1) return;
      next = headers.next();
      if (terminator === '"' && end === valueStart) continue;

      const value = text.slice(valueStart, end);
      if (terminator === '"') {
        constants.set(owner[1], value);
      } else {
        for (const literal of value.matchAll(/"([^"]+)"/gu)) constants.set(owner[1], literal[1]);
      }
      start = end + 1;
      break;
    }
  }
}

/// The engine's own answer: `orvlet-engine bench --list-model-types` prints the model types the
/// runtimes really admit (row 1721). Used when the release binary exists; the source scan above is
/// the fallback for a checkout without a build (it can miss types registered behind lazy constants).
function engineModelTypesFromBinary() {
  // ORVLET_ENGINE_BINARY lets a fresh checkout use its debug build's own answer instead of a
  // stale release binary left in a cloned .build cache (row 1721 refresh, 2026-11-10).
  const binary = process.env.ORVLET_ENGINE_BINARY ?? join(engineDir, ".build/release/orvlet-engine");
  if (!existsSync(binary)) return null;
  try {
    const raw = execFileSync(binary, ["bench", "--list-model-types"], { encoding: "utf8", timeout: 300_000, maxBuffer: 1024 * 1024 });
    const parsed = JSON.parse(raw);
    return { types: new Set([...(parsed.mlxChat ?? []), ...(parsed.mlxVision ?? [])]), fromBinary: true };
  } catch {
    return null;
  }
}

/// GGUF architecture names the engine's pinned llama.cpp source knows (src/llama-arch.cpp).
function ggufArchitectures() {
  const llamaDir = join(engineDir, ".build/llama");
  const names = new Set();
  if (!existsSync(llamaDir)) return names;
  for (const entry of readdirSync(llamaDir)) {
    const file = join(llamaDir, entry, "src/llama-arch.cpp");
    if (!entry.startsWith("llama.cpp-") || !existsSync(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(/\{\s*LLM_ARCH_\w+,\s*"([^"]+)"\s*\}/gu)) names.add(match[1]);
  }
  return names;
}



// About 4.5 bits per weight at 4-bit with group scales, plus 10% for KV cache and activations.
// Fits when that is within 75% of unified memory (the default Metal working-set share).
function fitsAt4Bit(parameters) {
  if (!Number.isFinite(parameters) || parameters <= 0) return undefined;
  const bytes = parameters * 4.5 / 8 * 1.1;
  return bytes <= memoryGB * 1e9 * 0.75;
}

// Public metadata only. All HTTP attempts and immutable cache inputs are auditable.
const cache = args.get("cache") ?? `${out}.cache${flags.has("force") ? `-${Date.now()}` : ""}`;
await fs.mkdir(cache, { recursive: true });
const requestReceipts = [];
let httpAttempts = 0;
const digest = (value) => createHash("sha256").update(value).digest("hex");
async function requestJSON(url, detail = false) {
  const parsedURL = new URL(url);
  if (parsedURL.origin !== "https://huggingface.co" || !parsedURL.pathname.startsWith("/api/models")) throw new Error("Non-public-model-metadata URL refused");
  const path = join(cache, `${digest(url)}.json`);
  try {
    const saved = JSON.parse(await fs.readFile(path, "utf8"));
    if (saved.url !== url || digest(JSON.stringify(saved.body)) !== saved.sha256) throw new Error("Metadata cache integrity failure");
    requestReceipts.push({ url, path, cacheHit: true, status: saved.status, fetchedAt: saved.fetchedAt, sha256: saved.sha256, link: saved.link });
    if (saved.status !== 200) throw new Error(`Cached HTTP ${saved.status}`);
    return saved;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (flags.has("offline-cache")) throw new Error(`Offline metadata cache miss: ${url}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const allowance = detail && enumerating ? maxRequests - Math.max(0, maxPages - pages.length) : maxRequests;
    if (httpAttempts >= allowance) throw new Error(detail ? `Detail HTTP attempt allowance ${allowance} reached; enumeration pages reserved` : `HTTP attempt budget ${maxRequests} reached`);
    httpAttempts++;
    try {
      const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000), redirect: "error" });
      const body = await response.json();
      const saved = { url, status: response.status ?? (response.ok ? 200 : 500), fetchedAt: new Date().toISOString(),
        link: response.headers?.get("link") ?? null, sha256: digest(JSON.stringify(body)), body };
      requestReceipts.push({ ...saved, body: undefined, path, attempt: attempt + 1 });
      // A retryable response is retained in the attempt receipt, not used as a success cache.
      if (!response.ok && (response.status === 429 || response.status >= 500) && attempt < 2) {
        console.error(`metadata HTTP ${response.status}; retry ${attempt + 1}/2: ${url}`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        continue;
      }
      await fs.writeFile(path, `${JSON.stringify(saved)}\n`, { flag: "wx" });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
      return saved;
    } catch (error) {
      requestReceipts.push({ url, attempt: attempt + 1, error: error.message });
      throw error;
    }
  }
  throw new Error("Metadata attempts exhausted");
}
async function getJSON(url, detail = false) { return (await requestJSON(url, detail)).body; }

const EXPAND = ["trendingScore", "downloads", "likes", "safetensors", "gguf", "config", "cardData", "tags", "pipeline_tag", "createdAt", "gated", "sha"]
  .map((field) => `expand[]=${field}`).join("&");

async function quantAvailability(name) {
  const search = encodeURIComponent(name);
  const [mlx, gguf] = await Promise.all([
    getJSON(`${API}?search=${search}&filter=mlx&limit=3`),
    getJSON(`${API}?search=${search}&filter=gguf&limit=3`),
  ]);
  return { mlx: mlx.map((m) => m.id), gguf: gguf.map((m) => m.id) };
}

let supplements = new Map(), identityMetadataInput = null;
if (args.has("identity-metadata")) {
  const path = args.get("identity-metadata");
  if ((await fs.stat(path)).size > 64 * 1024 * 1024) throw new Error("Identity metadata exceeds 64 MiB");
  const bytes = await fs.readFile(path);
  const records = JSON.parse(bytes.toString("utf8"));
  supplements = parseIdentityMetadata(records, digest);
  identityMetadataInput = { path, sha256: digest(bytes), records: records.length };
}
const scanned = engineModelTypes();
const binary = flags.has("no-engine-binary") ? null : engineModelTypesFromBinary();
const supportedTypes = binary?.types ?? scanned.types;
const supportSource = binary
  ? `model_type listed by the engine binary itself (orvlet-engine bench --list-model-types: ${supportedTypes.size} types)`
  : scanned.factoriesFound === 2
    ? `model_type registered by the pinned mlx-swift-lm LLM/VLM factories or the engine's registerModelType calls (source scan; ${supportedTypes.size} types)`
    : "engine build checkouts missing: mlx-swift-lm factories not found, so support is reported only for the engine's own registrations";
const supportedGGUF = ggufArchitectures();
const snapshot = {
  schema: "orvlet.trending-model-families.v1",
  takenAt: new Date().toISOString(),
  memoryGB, fitRule: "parameters × 4.5 bits × 1.1 ≤ 75% of unified memory",
  ggufSupport: `GGUF general.architecture known to the engine's pinned llama.cpp source (${supportedGGUF.size} architectures)`,
  engineSupport: supportSource,
  identityMetadataInput, pipelines: {},
};
// The global stream provides one cross-pipeline order, rather than three truncated samples.
const firstURL = `${API}?sort=trendingScore&direction=-1&limit=${limit}&${EXPAND}`;
const metadata = new Map(), intake = [], pages = [];
const seenURLs = new Set();
const detailResults = new Map();
const completedModels = new Map();
let enumerating = true;
const identityEvidence = (model, field, value) => ({ repo: model.id, revision: model.sha ?? null, field, value });
async function completeMetadata(model, fitLookup = false) {
  if (completedModels.has(model.id)) return completedModels.get(model.id);
  if (model.config?.model_type && (!fitLookup || Number.isFinite(parametersOf(model)))) return model;
  if (!detailResults.has(model.id)) {
    try {
      const data = await getJSON(`${API}/${model.id.split("/").map(encodeURIComponent).join("/")}?${EXPAND}`, true);
      if (data.id !== model.id) throw new Error("Model-info identity mismatch");
      metadata.set(model.id, { ...model, ...data });
      completedModels.set(model.id, metadata.get(model.id));
      detailResults.set(model.id, { status: "looked up", parameters: parametersOf(data) ?? null });
    } catch (error) { detailResults.set(model.id, { status: "unresolved", reason: error.message }); }
  }
  return metadata.get(model.id) ?? model;
}
async function resolveIdentity(model, chain = []) {
  if (chain.includes(model.id) || chain.length >= 4) return { family: null, reason: "lineage cycle or depth bound", chain };
  model = await completeMetadata(model);
  const own = identityDeclarations(model, supplements), { type, pipeline } = own;
  const base = model.cardData?.base_model;
  const parents = base == null ? [] : (Array.isArray(base) ? base : [base]);
  if (parents.some((id) => typeof id !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(id))) {
    return { family: null, reason: "invalid declared base_model identity" };
  }
  if (parents.length) {
    const identities = [];
    for (const id of [...new Set(parents)]) {
      let parent = metadata.get(id) ?? { id };
      parent = await completeMetadata(parent);
      const identity = await resolveIdentity(parent, [...chain, model.id]);
      identities.push(identity);
    }
    const groups = new Set(identities.map((identity) => identity.family));
    if (groups.size !== 1 || groups.has(null)) {
      const family = typeof type === "string" && type.trim() ? declaredFamily(type) : null;
      if (family && identities.every((identity) => missingAncestryAllows(identity, family))) {
        return { family, evidence: [own.typeEvidence], unresolvedLineage: { parents, identities } };
      }
      return { family: null, reason: "declared lineage unresolved or conflicting", parents, identities };
    }
    return { family: identities[0].family, evidence: [identityEvidence(model, "cardData.base_model", parents), ...identities.flatMap((identity) => identity.evidence ?? [])] };
  }
  if (typeof type === "string" && type.trim()) return { family: declaredFamily(type), evidence: [own.typeEvidence] };
  const gguf = model.gguf?.architecture;
  if (typeof gguf === "string") {
    const group = declaredFamily(gguf);
    // Do not count a new GGUF spelling as another family without declared lineage or an exact config type.
    if (!group.startsWith("architecture:") || [...metadata.values()].some((entry) => entry.config?.model_type === gguf)) {
      return { family: group, evidence: [identityEvidence(model, "gguf.architecture", gguf)] };
    }
  }
  const pipelineFamily = type == null ? declaredPipelineFamily(pipeline) : null;
  if (pipelineFamily) return { family: pipelineFamily, evidence: [own.pipelineEvidence] };
  return { family: null, reason: "no resolved declared architecture/lineage; repository name is not family identity" };
}
function nextURL(link, current) {
  if (!link) return null;
  const next = link.match(/<([^>]+)>;\s*rel="next"/u)?.[1];
  if (!next) throw new Error("Unrecognized pagination Link header");
  const url = new URL(next), initial = new URL(firstURL);
  if (url.origin !== initial.origin || url.pathname !== initial.pathname || !url.searchParams.get("cursor")) throw new Error("Unsafe pagination continuation");
  // HF rewrites expand[] as expand in its Link header. All other query values must be retained.
  const values = (u) => [...u.searchParams].filter(([key]) => key !== "cursor").map(([key, value]) => `${key.replace("[]", "")}=${value}`).sort();
  if (JSON.stringify(values(url)) !== JSON.stringify(values(initial)) || next === current) throw new Error("Pagination query/order changed");
  return next;
}
let next = firstURL, stopReason = "page bound", intakeError = null, orderVerified = true, priorScore = Infinity;
let selected = [];
for (let page = 0; page < maxPages && next; page++) {
  if (seenURLs.has(next)) { stopReason = "repeated cursor"; break; }
  seenURLs.add(next);
  try {
    const response = await requestJSON(next);
    const models = response.body;
    if (!Array.isArray(models) || models.length > limit || models.some((model) => typeof model.id !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(model.id))) throw new Error("Invalid bounded model page");
    const receipt = { url: next, fetchedAt: response.fetchedAt, sha256: response.sha256, link: response.link, rows: models.length };
    pages.push(receipt);
    for (const model of models) {
      const score = model.trendingScore;
      if (!Number.isFinite(score) || score > priorScore) orderVerified = false;
      priorScore = Number.isFinite(score) ? score : priorScore;
      if (intake.some((entry) => entry.model.id === model.id)) continue;
      metadata.set(model.id, completedModels.get(model.id) ?? model);
      intake.push({ model, rank: intake.length + 1 });
    }
    // Re-resolve from retained source metadata so later declared parents can join earlier entries.
    for (const entry of intake) entry.identity = await resolveIdentity(metadata.get(entry.model.id));
    selected = [...new Set(intake.map((entry) => entry.identity.family).filter(Boolean))].slice(0, targetFamilies);
    next = nextURL(response.link, next);
    if (selected.length === targetFamilies) { stopReason = "target identified"; break; }
    if (!next) { stopReason = "endpoint exhausted"; break; }
  } catch (error) { stopReason = "intake error or request bound"; intakeError = error.message; break; }
}
enumerating = false;
// Fit completion is limited to selected/identity-unresolved intake, after ranking enumeration.
for (const entry of intake.filter((item) => selected.includes(item.identity?.family) || !item.identity?.family)) {
  if (!Number.isFinite(parametersOf(metadata.get(entry.model.id)))) await completeMetadata(metadata.get(entry.model.id), true);
}
// A detail lookup may reveal lineage absent from the list response. Recompute before claiming distinctness.
for (const entry of intake) entry.identity = await resolveIdentity(metadata.get(entry.model.id));
selected = [...new Set(intake.map((entry) => entry.identity?.family).filter(Boolean))].slice(0, targetFamilies);
if (stopReason === "target identified" && selected.length < targetFamilies) stopReason = "detail lineage reduced distinct count; continuation retained";
const cutoff = selected.length === targetFamilies ? intake.find((entry) => entry.identity?.family === selected.at(-1)).rank : Infinity;
const unresolvedIdentities = intake.filter((entry) => !entry.identity?.family);
const prefixGaps = unresolvedIdentities.filter((entry) => entry.rank <= cutoff);
snapshot.sampling = {
  unit: "distinct source-backed family groups", targetFamilies, pageSize: limit, maxPages, maxRequests,
  endpoint: firstURL, ranking: "first family occurrence in global descending trendingScore stream; ties retain server order",
  identityRule: "declared lineage first; existing broad config architecture groups; exact unknown config.model_type; exact pipeline class leaf namespace; no repository-name families",
  taxonomyLimit: "HF supplies model metadata, not an authoritative family ranking or taxonomy",
  identifiedFamilies: selected.length, familyRankingEstablished: selected.length === targetFamilies && !prefixGaps.length && orderVerified && !intakeError,
  stopReason, intakeError, endpointExhausted: stopReason === "endpoint exhausted", nextURL: next,
  orderVerified, unresolvedPrefixIdentities: prefixGaps.length, httpAttempts, pages, requests: requestReceipts,
};
snapshot.source = firstURL;
snapshot.unresolvedIdentityRows = unresolvedIdentities.map((entry) => ({ repo: entry.model.id, rank: entry.rank, identity: entry.identity, metadataLookup: detailResults.get(entry.model.id) ?? null }));
snapshot.intake = intake.map((entry) => ({ repo: entry.model.id, rank: entry.rank, family: entry.identity?.family ?? null, identity: entry.identity }));
for (const entry of snapshot.unresolvedIdentityRows) {
  const model = metadata.get(entry.repo);
  entry.parameters = parametersOf(model) ?? null;
  entry.fits128GB4bit = fitsAt4Bit(parametersOf(model)) ?? null;
  entry.metadataLookup = detailResults.get(entry.repo) ?? null;
}
const allRows = [];
snapshot.pipelines.global = intake.filter((entry) => selected.includes(entry.identity?.family)).map((entry) => {
  const model = completedModels.get(entry.model.id) ?? metadata.get(entry.model.id);
  const own = identityDeclarations(model, supplements);
  const parameters = parametersOf(model);
  const tags = model.tags ?? [];
  const row = {
    rank: entry.rank, repo: model.id, revision: model.sha ?? null, family: entry.identity.family, familyIdentity: entry.identity,
    pipelineClass: declaredPipelineFamily(own.pipeline) ? own.pipeline : undefined,
    modelType: own.type, parameters, parametersB: parameters ? Number((parameters / 1e9).toFixed(2)) : undefined,
    parameterEvidence: Number.isFinite(parameters) ? identityEvidence(model, model.safetensors?.total != null ? "safetensors.total" : "gguf.total", parameters) : null,
    metadataLookup: detailResults.get(model.id) ?? null,
    licence: model.cardData?.license ?? tags.find((tag) => tag.startsWith("license:"))?.slice(8),
    gated: Boolean(model.gated), pipeline: model.pipeline_tag, trendingScore: entry.model.trendingScore, downloads: entry.model.downloads,
    fits128GB4bit: fitsAt4Bit(parameters),
    engineArchitectureRegistered: own.type ? supportedTypes.has(own.type) : undefined,
    ggufArchitecture: model.gguf?.architecture,
    engineGGUFArchitectureKnown: model.gguf?.architecture ? supportedGGUF.has(model.gguf.architecture) : undefined,
    repoIsMLX: tags.includes("mlx"), repoIsGGUF: tags.includes("gguf") || Boolean(model.gguf),
  };
  allRows.push(row);
  return row;
});

// Quantized availability per base name, looked up once per name (MLX and GGUF conversions).
if (!flags.has("no-quant-lookup")) {
  const names = new Map();
  for (const row of allRows) {
    const name = row.repo.split("/")[1].replace(/[-_.](gguf|mlx|\d+bit|bf16|fp8|nvfp4|mxfp4|awq|gptq|q\d.*)$/iu, "");
    row.baseName = name;
    names.set(name, undefined);
  }
  const queue = [...names.keys()];
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (queue.length) {
      const name = queue.shift();
      try { names.set(name, await quantAvailability(name)); } catch (error) { names.set(name, { error: String(error.message) }); }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }));
  for (const row of allRows) {
    const found = names.get(row.baseName);
    row.mlxAvailable = row.repoIsMLX || Boolean(found?.mlx?.length);
    row.ggufAvailable = row.repoIsGGUF || Boolean(found?.gguf?.length);
    row.quantExamples = found?.error ? { error: found.error } : { mlx: found?.mlx?.[0], gguf: found?.gguf?.[0] };
  }
}

// Families: every trending row grouped, with the best rank and what the engine can do with it.
const families = new Map();
for (const row of allRows) {
  const family = families.get(row.family) ?? { family: row.family, repos: 0, bestRank: Infinity, pipelines: new Set(), modelTypes: new Set(),
    unsupportedTypes: new Set(), fittingRepos: 0, nonFittingRepos: 0, unknownFitRepos: 0, licences: new Set() };
  family.repos++;
  family.bestRank = Math.min(family.bestRank, row.rank);
  for (const [pipeline, rows] of Object.entries(snapshot.pipelines)) if (rows.includes(row)) family.pipelines.add(pipeline);
  if (row.modelType) family.modelTypes.add(row.modelType);
  if (row.modelType && row.engineArchitectureRegistered === false) family.unsupportedTypes.add(row.modelType);
  if (row.ggufArchitecture && row.engineGGUFArchitectureKnown === false) family.unsupportedTypes.add(`gguf:${row.ggufArchitecture}`);
  if (row.fits128GB4bit === true) family.fittingRepos++;
  if (row.fits128GB4bit === false) family.nonFittingRepos++;
  if (row.fits128GB4bit === undefined) family.unknownFitRepos++;
  if (row.licence) family.licences.add(row.licence);
  families.set(row.family, family);
}
snapshot.families = [...families.values()].sort((a, b) => a.bestRank - b.bestRank).map((family) => ({
  ...family, pipelines: [...family.pipelines], modelTypes: [...family.modelTypes], unsupportedTypes: [...family.unsupportedTypes], licences: [...family.licences],
}));
for (const [index, family] of snapshot.families.entries()) family.familyRank = index + 1;

if (args.get("previous") && existsSync(args.get("previous"))) {
  const previous = JSON.parse(readFileSync(args.get("previous"), "utf8"));
  const before = new Set(Object.values(previous.pipelines).flat().map((row) => row.repo));
  const now = new Set(allRows.map((row) => row.repo));
  const beforeFamilies = new Set(previous.families.map((family) => family.family));
  snapshot.diff = {
    previousTakenAt: previous.takenAt,
    newRepos: [...now].filter((repo) => !before.has(repo)),
    droppedRepos: [...before].filter((repo) => !now.has(repo)),
    newFamilies: snapshot.families.map((family) => family.family).filter((family) => !beforeFamilies.has(family)),
    droppedFamilies: [...beforeFamilies].filter((family) => !families.has(family)),
  };
}

snapshot.sampling.httpAttempts = httpAttempts;
snapshot.sampling.requests = requestReceipts;
writeFileSync(out, `${JSON.stringify(snapshot, null, 1)}\n`);
console.log(`intake: ${intake.length} unique repos; ${selected.length}/${targetFamilies} identified families; ${stopReason}; identity gaps ${prefixGaps.length}; ranking established ${snapshot.sampling.familyRankingEstablished}`);
console.log(`snapshot ${snapshot.takenAt}: ${allRows.length} rows, ${snapshot.families.length} families → ${out}`);
for (const family of snapshot.families.slice(0, 40)) {
  console.log(`${String(family.repos).padStart(3)}  best #${String(family.bestRank).padEnd(3)} ${family.family.padEnd(36)} ` +
    `fit ${family.fittingRepos}/${family.fittingRepos + family.nonFittingRepos}  unsupported: ${family.unsupportedTypes.join(",") || "-"}`);
}
if (snapshot.diff) console.log(`diff vs ${snapshot.diff.previousTakenAt}: +${snapshot.diff.newRepos.length} / -${snapshot.diff.droppedRepos.length} repos; new families: ${snapshot.diff.newFamilies.join(", ") || "none"}`);

if (intakeError) process.exitCode = 2;
