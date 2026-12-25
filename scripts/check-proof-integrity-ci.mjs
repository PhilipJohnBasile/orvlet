// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { runtimeContractFor } from "./lib/runtime-promotion-receipt.mjs";
import { tsImport } from "tsx/esm/api";

const root = fileURLToPath(new URL("../", import.meta.url));
const archivedManifestUrl = new URL("./proof-integrity-archived-non-json.json", import.meta.url);
const sha256Hex = /^[0-9a-f]{64}$/;
const shared = new URL("../packages/shared/package.json", import.meta.url).href;
const load = (subpath) => tsImport("@orvlet/shared/" + subpath, shared);
const { componentReceiptSchema, validateComponentReceipts, recomputePairedBootstrapCI, verifyClaimedPairedBootstrapCI } =
  await load("cli-and-ops/proof-integrity-validator");
const { hashClaimCapsuleReceiptData: hash, validateClaimCapsule } = await load("claim-capsule");
const { hashUniqueAuditSuite, validatePreRegisteredCapsule } = await load("verifier-receipt-hardening");
const git = promisify(execFile);
const corpusRoot = "docs/parity-workstreams/receipts/";
const object = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (c) => c.repeat(64);

async function* committedFiles() {
  const opts = { cwd: root, maxBuffer: 32 * 1024 ** 2 };
  const { stdout: revision } = await git("git", ["rev-parse", "HEAD"], opts);
  const head = revision.trim();
  const { stdout: listed } = await git("git", ["ls-files", "-z", "--with-tree=" + head, "--", corpusRoot], opts);
  const tracked = new Set(listed.split("\0"));
  const { stdout: tree } = await git("git", ["ls-tree", "-rz", head, "--", corpusRoot], opts);
  const entries = tree.split("\0").filter((entry) => entry.endsWith(".json")).map((entry) => {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const [mode, type, oid] = entry.slice(0, tab).split(" ");
    if (!tracked.has(path) || type !== "blob" || !mode.startsWith("100")) throw new Error("Unexpected Git entry: " + path);
    return { path, oid };
  });
  // Read immutable objects in small batches. Working-tree edits and scratch files cannot affect a run.
  for (let start = 0; start < entries.length; start += 64) {
    const batch = entries.slice(start, start + 64);
    const pending = git("git", ["cat-file", "--batch"], { cwd: root, encoding: "buffer", maxBuffer: 256 * 1024 ** 2 });
    pending.child.stdin.end(batch.map(({ oid }) => oid).join("\n") + "\n");
    const { stdout } = await pending;
    let offset = 0;
    for (const entry of batch) {
      const newline = stdout.indexOf(10, offset);
      const [oid, type, size] = stdout.toString("ascii", offset, newline).split(" ");
      if (oid !== entry.oid || type !== "blob") throw new Error("Missing blob: " + entry.path);
      offset = newline + 1;
      yield [entry.path, stdout.subarray(offset, offset + Number(size))];
      offset += Number(size) + 1;
    }
  }
}

async function* fixtureFiles(base, dir = base) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* fixtureFiles(base, path);
    else if (entry.name.endsWith(".json")) {
      if (!entry.isFile()) throw new Error("Expected regular fixture file: " + path);
      yield [relative(base, path), await readFile(path)];
    }
  }
}

const componentLike = (v) => object(v) && ("componentId" in v || "codePath" in v ||
  ("format" in v && ("loader" in v || ("backend" in v && "sha256" in v))));

function inspect(value) {
  let components = 0;
  const pairs = [];
  const errors = [];
  function checkComponents(items) {
    const result = validateComponentReceipts(items);
    components += result.validatedCount;
    errors.push(...result.errors);
  }
  function paired(section) {
    const { baseline, candidate, seed, resamples, alpha } = section;
    const claimed = section.claimed ?? section.claimedCI ??
      (["ciLow", "ciHigh", "pointDelta", "mcnemarPValue"].some((key) => key in section) ? section : undefined);
    if (section.claimed === null || section.claimedCI === null) throw new Error("Empty statistical claim");
    if (!Array.isArray(baseline) || !Array.isArray(candidate)) throw new Error("Expected paired outcome arrays");
    if (seed !== undefined && !Number.isSafeInteger(seed)) throw new Error("Invalid bootstrap seed");
    const options = { seed, resamples, alpha };
    if (claimed === undefined) pairs.push(recomputePairedBootstrapCI(baseline, candidate, options));
    else {
      const result = verifyClaimedPairedBootstrapCI(claimed, baseline, candidate, options);
      if (claimed.mcnemarPValue === null && result.recomputed.mcnemarPValue !== null) errors.push("Missing binary McNemar p-value");
      pairs.push(result.recomputed);
      errors.push(...result.mismatches);
    }
  }
  function visit(node) {
    if (Array.isArray(node)) {
      if (node.some(componentLike)) checkComponents(node);
      else for (const child of node) visit(child);
      return;
    }
    if (!object(node)) return;
    if (componentLike(node) && !("components" in node || "componentReceipts" in node)) { checkComponents([node]); return; }
    if ("pairedBootstrap" in node) paired(node.pairedBootstrap);
    if ("componentReceipts" in node) checkComponents(node.componentReceipts);
    const runtimeComponents = Array.isArray(node.components) && node.components.some((item) =>
      object(item) && ("loader" in item || "backend" in item || "componentId" in item || "codePath" in item));
    if (runtimeComponents) {
      const contract = runtimeContractFor(node.rowId);
      if (contract) {
        const path = Array.isArray(node.codePath) ? node.codePath : [];
        let matched = 0;
        for (const entry of path) if (entry === contract.codePath[matched]) matched++;
        if (matched !== contract.codePath.length) errors.push("Missing registered shipping code path");
        if (node.profile !== contract.profile || (contract.draftMethod && contract.draftMethod !== node.draftMethod)) {
          errors.push("Registered runtime profile or draft method mismatch");
        }
        for (const expected of contract.components) {
          if (!node.components.some((item) => item?.role === expected.role && item.backend === expected.backend &&
              item.format === expected.format)) errors.push("Missing registered runtime component: " + expected.backend);
        }
      }
      const normalized = node.components.map((item) => {
        if (!object(item)) return item;
        if (item.loader && item.backend && item.loader !== item.backend) errors.push("Component loader/backend mismatch");
        return { componentId: item.componentId ?? item.id ?? item.name ?? (item.role && item.role + "/" + item.backend), loader: item.loader ?? item.backend,
          format: item.format, codePath: item.codePath ?? (Array.isArray(node.codePath) ? node.codePath.join(" -> ") : node.codePath), sha256: item.sha256 };
      });
      if (contract && node.components.every((item) => object(item) && item.codePath === undefined)) {
        // A shared shipping chain belongs to the row. Each role must match its independently registered backend.
        const ids = new Set();
        for (const [index, item] of normalized.entries()) {
          const original = node.components[index];
          const allowed = contract.components.some((c) => c.role === original.role && c.backend === item.loader && c.format === item.format);
          if (!allowed || ids.has(item.componentId) || !componentReceiptSchema.safeParse(item).success) {
            errors.push("Invalid registered runtime component: " + item.componentId);
          } else components++;
          ids.add(item.componentId);
        }
      } else checkComponents(normalized);
    }
    if (Array.isArray(node.baseline) && Array.isArray(node.candidate)) {
      if (node.baseline.some((row) => object(row) && "caseName" in row)) {
        const scores = (rows) => rows.map((row, index) => {
          if (!["passed", "failed"].includes(row.status) || row.caseName !== node.baseline[index]?.caseName ||
              row.model !== node.baseline[index]?.model) throw new Error("Unmatched paired evaluation case");
          return Number(row.status === "passed");
        });
        paired({ baseline: scores(node.baseline), candidate: scores(node.candidate), claimed: node.claimed });
      } else paired(node);
    }
    for (const key of ["pairedOutcomes", "retrievalCases"]) {
      if (key in node) paired({ baseline: node[key].map((r) => r.baseline),
        candidate: node[key].map((r) => r.candidate), claimed: node.claimed });
    }
    if (node.tasks?.some?.((r) => object(r?.packet) && object(r?.baseline) && "solved" in r.packet)) {
      const scores = (arm) => node.tasks.map((r) => {
        if (typeof r[arm]?.solved !== "boolean") throw new Error("Missing paired task grade");
        return Number(r[arm].solved);
      });
      paired({ baseline: scores("baseline"), candidate: scores("packet") });
    }
    if (Array.isArray(node.packed?.trainLosses) && Array.isArray(node.unpacked?.trainLosses)) {
      paired({ baseline: node.unpacked.trainLosses, candidate: node.packed.trainLosses });
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "components" && runtimeComponents) continue;
      if (!["pairedBootstrap", "componentReceipts", "retrievalCases", "pairedOutcomes"].includes(key)) visit(child);
    }
  }
  visit(value);
  return { components, pairs, errors };
}

function mutantBattery() {
  const mutants = [];
  function challenge(name, clean, dirty, reason) {
    mutants.push({ name, controlPassed: clean, rejected: dirty.includes(reason), reason });
  }
  const component = { componentId: "draft", loader: "mlx", format: "mlx-safetensors", codePath: "mlx/load", sha256: digest("a") };
  for (const [name, change, reason] of [
    ["gguf-format", { format: "gguf" }, "incompatible with loader"],
    ["gguf-code-path", { codePath: "llama.cpp/gguf" }, "contradicts loader"],
  ]) {
    challenge(name, inspect({ componentReceipts: [component] }).errors.length === 0,
      inspect({ componentReceipts: [{ ...component, ...change }] }).errors.join(" "), reason);
  }
  const registered = runtimeContractFor(3285);
  const inkling = { rowId: 3285, profile: registered.profile, codePath: registered.codePath,
    components: registered.components.map((c) => ({ ...c, sha256: digest("a"), codePath: c.backend + "/load" })) };
  challenge("gguf-only-for-mixed-inkling-claim", inspect(inkling).errors.length === 0,
    inspect({ ...inkling, components: inkling.components.slice(1) }).errors.join(" "), "Missing registered runtime component: mlx");
  const pairedBootstrap = { baseline: [0, 1, 0, 0], candidate: [1, 1, 0, 1] };
  const summary = inspect({ pairedBootstrap }).pairs[0];
  const ci = (claimed) => inspect({ pairedBootstrap: { ...pairedBootstrap, claimed } }).errors;
  for (const field of ["ciLow", "ciHigh", "mcnemarPValue"]) {
    challenge("stale-" + field, ci(summary).length === 0, ci({ ...summary, [field]: 2 }).join(" "), field + " mismatch");
  }
  const data = { manifestSha256: digest("b") };
  const verifierReceipt = { version: 1, command: "node probe", toolchainVersions: { node: "26" },
    exitCode: 0, executedAssertions: 2, verdict: "PASS", stdoutSha256: digest("a"),
    verifierRevisionSha256: digest("b"), sandboxProfileSha256: digest("c"), runCount: 3,
    unanimous: true, recordedAt: "2026-11-30T01:00:00Z", candidateRevision: "rev-1" };
  const receipt = { recordedAt: verifierReceipt.recordedAt, data, sha256: hash(data), positiveControlObserved: true, verifierReceipt };
  const capsule = { version: 1, capsule: "cpu-control", state: "verdict", title: "CPU control", claim: "All probes passed",
    registered: { decisionRule: "Two successful assertions", registeredAt: "2026-11-30T00:00:00Z", positiveControl: "known good" },
    environment: { node: "26" }, rerun: { command: "node probe" }, receipt, verdict: { outcome: "cleared", summary: "Ran probes" } };
  const clean = validateClaimCapsule(capsule).valid;
  for (const [name, change, reason] of [
    ["swapped-manifest", { data: { manifestSha256: digest("c") } }, "receipt_sha256_mismatch"],
    ["zero-assertions", { verifierReceipt: { ...verifierReceipt, executedAssertions: 0 } }, "verifier_receipt_not_passed"],
    ["failed-assertions", { verifierReceipt: { ...verifierReceipt, exitCode: 1 } }, "verifier_receipt_not_passed"],
    ["missing-assertions", { verifierReceipt: { passed: true } }, "verifier_receipt_not_passed"],
  ]) {
    const dirty = validateClaimCapsule({ ...capsule, receipt: { ...receipt, passed: true, ...change } });
    challenge(name, clean, dirty.reasons, reason);
  }
  const cases = ["a", "b"].map((family) => ({ language: "js", family, candidateSource: family, testSource: "check()" }));
  const suite = (entries) => hashUniqueAuditSuite(entries, new Map(cases.map((c) => [c.family, c.language])),
    (source) => [{ kind: "code", text: source }]);
  challenge("duplicate-probe-body", suite(cases).ok, [suite([cases[0], { ...cases[1], candidateSource: "a" }]).reason], "recycled-audit-body");
  const rules = { registered_at: "2026-11-30T00:00:00Z", dataset_slice_sha256: digest("a"), positive_control: "positive",
    known_dirty_mutants: ["dirty"], teacher_baseline: "teacher", stage_snapshot_shas: { frozen: digest("b") },
    rerun_command: "node probe", fixed_work_tokens: 10 };
  const headers = new Map();
  const receipts = ["positive", "dirty", "teacher"].map((control) => {
    const header = { recorded_at: verifierReceipt.recordedAt, stage: "frozen", stage_snapshot_sha256: digest("b"),
      dataset_slice_sha256: digest("a"), control, outcome: control === "dirty" ? "killed" : "passed",
      unprivileged: true, contention_samples: 0, work_tokens: 10, ms_per_token: 1 };
    const receipt_sha256 = hash(["receipt", header]);
    headers.set(receipt_sha256, hash(header));
    return { ...header, receipt_sha256 };
  });
  const previous = { pre_registered_capsule: rules, receipts, corrections: [] };
  const initial = validatePreRegisteredCapsule(previous, hash(rules), headers);
  const rewritten = validatePreRegisteredCapsule({ ...previous, receipts: [...receipts].reverse() },
    hash(rules), headers, { capsule: previous, sha256: initial.sha256 });
  challenge("rfc-v02-history-rewrite", initial.ok, [rewritten.reason], "capsule-history-rewritten");
  return mutants;
}

export function validateArchivedManifest(raw) {
  if (!object(raw)) throw new Error("Archived non-JSON manifest must be a JSON object");
  for (const [path, entry] of Object.entries(raw)) {
    if (!path.startsWith(corpusRoot) || !path.endsWith(".json")) throw new Error("Invalid archived non-JSON manifest path: " + path);
    if (!object(entry) || typeof entry.sha256 !== "string" || !sha256Hex.test(entry.sha256) ||
        typeof entry.category !== "string" || !entry.category.trim() || typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error("Invalid archived non-JSON manifest entry: " + path);
    }
  }
  return raw;
}

export async function evaluateCorpus(files, { archivedManifest = null, strictArchived = false } = {}) {
  const manifest = archivedManifest ? validateArchivedManifest(archivedManifest) : null;
  const seenArchived = new Set();
  const corpus = { scanned: 0, componentFiles: 0, components: 0, legacyFiles: 0, archivedInvalidFiles: 0, invalidFiles: 0, paired: [], errors: [] };
  for await (const [path, bytes] of files) {
    corpus.scanned++;
    const archived = manifest && Object.hasOwn(manifest, path) ? manifest[path] : null;
    let document;
    let parseError = null;
    try {
      document = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
    } catch (error) {
      const position = /position (\d+)/.exec(error.message)?.[1];
      parseError = "Invalid UTF-8 JSON" + (position ? " at offset " + position : "");
    }
    if (parseError) {
      if (archived) {
        seenArchived.add(path);
        const actualSha = createHash("sha256").update(bytes).digest("hex");
        if (actualSha !== archived.sha256) {
          corpus.invalidFiles++;
          corpus.errors.push({ path, reason: `Archived non-JSON SHA-256 mismatch (expected ${archived.sha256}, got ${actualSha}): ${parseError}` });
        } else if (strictArchived) {
          corpus.invalidFiles++;
          corpus.errors.push({ path, reason: `Archived non-JSON rejected under --strict-archived (${archived.category}): ${parseError}` });
        } else corpus.archivedInvalidFiles++;
      } else {
        corpus.invalidFiles++;
        corpus.errors.push({ path, reason: parseError });
      }
      continue;
    }
    if (archived) {
      seenArchived.add(path);
      corpus.invalidFiles++;
      corpus.errors.push({ path, reason: "Stale archived non-JSON manifest entry: file is now valid UTF-8 JSON" });
      continue;
    }
    try {
      const result = inspect(document);
      for (const summary of result.pairs) corpus.paired.push({ path, ...summary });
      if (result.errors.length) throw new Error(result.errors.join("; "));
      if (result.components) {
        corpus.componentFiles++;
        corpus.components += result.components;
      } else corpus.legacyFiles++;
    } catch (error) {
      corpus.invalidFiles++;
      corpus.errors.push({ path, reason: error.message });
    }
  }
  if (manifest) {
    for (const path of Object.keys(manifest)) {
      if (!seenArchived.has(path)) corpus.errors.push({ path, reason: "Orphaned archived non-JSON manifest entry missing from corpus" });
    }
  }
  return corpus;
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: "boolean" }, "receipts-dir": { type: "string" },
    "strict-legacy": { type: "boolean" }, "strict-archived": { type: "boolean" }, "mutants-only": { type: "boolean" } } });
  const mutants = mutantBattery();
  const rejected = mutants.filter((m) => m.controlPassed && m.rejected).length;
  if (values["mutants-only"]) {
    if (values["receipts-dir"] !== undefined || values["strict-legacy"] || values["strict-archived"]) {
      throw new Error("--mutants-only cannot be combined with --receipts-dir, --strict-legacy or --strict-archived");
    }
    const ok = mutants.length === 12 && rejected === mutants.length;
    console.log(JSON.stringify({ ok, mode: "mutants-only", corpus: null, rejected, mutants }, null, values.json ? undefined : 2));
    process.exitCode = ok ? 0 : 1;
    return;
  }
  const useCommitted = values["receipts-dir"] === undefined;
  const archivedManifest = useCommitted ? JSON.parse(await readFile(archivedManifestUrl, "utf8")) : null;
  const files = useCommitted ? committedFiles() : fixtureFiles(resolve(values["receipts-dir"]));
  const corpus = await evaluateCorpus(files, { archivedManifest, strictArchived: Boolean(values["strict-archived"]) });
  const ok = corpus.scanned > 0 && !corpus.invalidFiles && !corpus.errors.length &&
    (!values["strict-legacy"] || !corpus.legacyFiles) && rejected === mutants.length;
  const report = { ok, corpus, rejected, mutants };
  console.log(JSON.stringify(report, null, values.json ? undefined : 2));
  process.exitCode = ok ? 0 : 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
