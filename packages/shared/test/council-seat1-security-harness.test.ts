import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import ts from "typescript";
import { z } from "zod";
import {
  buildDesktopSpawnEnvironment,
  sanitizeExternalSession,
} from "../src/session-import-hardening.js";
import { createSubagentCircuitBreaker, type SubagentCircuitDecision } from "../src/subagent-circuit-breaker.js";
import { hashClaimCapsuleReceiptData } from "../src/claim-capsule.js";
import { exportEd25519PublicKeyBase64, signVerifierReceipt } from "../src/verifier-receipt.js";
import {
  hashUniqueAuditSuite,
  resolveSpeculativePolicy,
  validatePreRegisteredCapsule,
  validateSpeculativeReachability,
  validateStagingSnapshot,
  verifyHubCommit,
  verifyIsolatedWitness,
  verifySandboxProbes,
  type AuditLexer,
} from "../src/verifier-receipt-hardening.js";
import {
  compactMiddleObservations,
  createAgentEpisodeGuard,
  createVerifyLoop,
  editFilesBatch,
  harvestTrailingSearchReplace,
  parseToolArguments,
  reasoningForReplay,
  repositoryTestVerdict,
  sanitizeThinkOnlyReply,
} from "../src/agent-harness-guards.js";

const digest = (byte: string) => byte.repeat(64);
const gitSha = (byte: string) => byte.repeat(40);
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("External open and fork keep inert text and redact approvals, recipes, and runtime identifiers", () => {
  const source = `{
    "title": "Imported work",
    "session_id": "old-session",
    "providerSessionId": "old-provider",
    "container-id": "old-container",
    "persistedToolApprovals": {"allow": true},
    "recipeRetry": {"retry": true},
    "recipeValues": {"value": "private"},
    "extension": {"canExecute": true},
    "__proto__": {"autoRun": true},
    "messages": [{"role":"assistant","content":"Historical text","provider_session_id":"old","tool_calls":[{}]},
                 {"role":"user","content":"Earlier request","permissions":{"allow":true}}]
  }`;
  const result = sanitizeExternalSession(source);
  assert.deepEqual(result, {
    status: "ok",
    payload: {
      title: "Imported work",
      messages: [{ role: "assistant", content: "Historical text" }, { role: "user", content: "Earlier request" }],
    },
    redactions: { approval: 2, recipe: 2, "runtime-identity": 4, unsupported: 3 },
  });
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("Unsupported roles and non-text or malformed sessions fail closed", () => {
  for (const input of [
    "null", "[]", "{}", '{"messages":[null]}', '{"messages":[{"role":"system","content":"run"}]}',
    '{"messages":[{"role":"assistant","content":[{"type":"tool_use"}]}]}',
  ]) assert.deepEqual(sanitizeExternalSession(input), { status: "refused", reason: "invalid-transcript" });
  assert.deepEqual(sanitizeExternalSession("{"), { status: "refused", reason: "invalid-json" });
  assert.deepEqual(sanitizeExternalSession(" ".repeat(20 * 1024 * 1024 + 1)), { status: "refused", reason: "size" });
});

test("Dotenv values enter only by exact allowlist and never override the trusted base", () => {
  const base = { PATH: "/trusted/bin", HOME: "/trusted", LANG: "en_US.UTF-8" };
  const ambient = {
    Path: "/ambient", APP_MODE: "local", PUBLIC_PORT: "2000", API_TOKEN: "hidden",
    APPROVED_KEY: "configured", approved_key: "different", NODE_OPTIONS: "--invalid",
    BASH_ENV: "startup", INVALID: "one\0two", EMPTY: undefined,
  };
  const result = buildDesktopSpawnEnvironment(base, ambient, ["Path", "APP_MODE", "APPROVED_KEY", "NODE_OPTIONS", "BASH_ENV"]);
  assert.deepEqual({ ...result.env }, { ...base, APP_MODE: "local", APPROVED_KEY: "configured" });
  assert.deepEqual(result.redactions, { unapproved: 2, secret: 2, invalid: 1, startupHook: 2 });
  assert.equal(JSON.stringify(result).includes("hidden"), false);
  assert.equal(ambient.API_TOKEN, "hidden");
});

const limits = { maxTurns: 2, maxTokens: 10, maxWallClockMs: 100, repeatedFailureLimit: 3, failureWindow: 5 };
function tripReason(decision: SubagentCircuitDecision) {
  assert.equal(decision.status, "tripped");
  return decision.reason;
}

test("Each breaker reserves the last permitted turn, then returns sticky cleanup directives", () => {
  const run = createSubagentCircuitBreaker(limits, 100);
  assert.deepEqual(run.observe({ type: "turn", nowMs: 100 }), { status: "ok", turnsLeft: 1, tokensLeft: 10, wallClockMsLeft: 100 });
  assert.equal(run.observe({ type: "turn", nowMs: 101 }).status, "ok");
  const tripped = run.observe({ type: "turn", nowMs: 102 });
  assert.deepEqual(tripped, {
    status: "tripped", reason: "turn-limit", pauseSubagent: true, abortTurn: true, terminateOwnedChildCommands: true,
  });
  assert.equal(run.observe({ type: "tick", nowMs: 500 }), tripped);
  assert.equal(createSubagentCircuitBreaker(limits, 500).observe({ type: "turn", nowMs: 500 }).status, "ok");
});

test("Input and output both spend tokens and the clock can trip on idle ticks", () => {
  const run = createSubagentCircuitBreaker(limits, 0);
  assert.deepEqual(run.observe({ type: "tokens", nowMs: 0, input: 4, output: 6 }), {
    status: "ok", turnsLeft: 2, tokensLeft: 0, wallClockMsLeft: 100,
  });
  assert.equal(tripReason(run.observe({ type: "tokens", nowMs: 10, input: 0, output: 1 })), "token-limit");
  const idle = createSubagentCircuitBreaker(limits, 0);
  assert.equal(idle.observe({ type: "tick", nowMs: 99.5 }).status, "ok");
  assert.equal(tripReason(idle.observe({ type: "tick", nowMs: 100 })), "wall-clock-limit");
});

test("Canonical argument retries and alternating errors trip inside the failure window", () => {
  const event = (tool: string, argumentsJson: string, errorSignature: string) =>
    ({ type: "tool-failed" as const, nowMs: 0, tool, argumentsJson, errorSignature });
  const run = createSubagentCircuitBreaker(limits, 0);
  assert.equal(run.observe(event("shell", '{"x":1,"y":2}', "error1")).status, "ok");
  assert.equal(run.observe(event("shell", '{"y":2,"x":1}', "error2")).status, "ok");
  assert.equal(run.observe(event("read", '{"x":1,"y":2}', "error1")).status, "ok");
  assert.equal(tripReason(run.observe(event("shell", '{"x":1, "y":2}', "error3"))), "repeated-tool-failure");

  const errors = createSubagentCircuitBreaker(limits, 0);
  for (const index of [0, 1]) assert.equal(errors.observe(event("read", `{"i":${index}}`, " file   unavailable ")).status, "ok");
  errors.observe({ type: "tool-succeeded", nowMs: 0 });
  assert.equal(errors.observe(event("read", '{"i":2}', "file unavailable")).status, "ok");
  assert.equal(errors.observe(event("read", '{"i":3}', "file unavailable")).status, "ok");
  assert.equal(tripReason(errors.observe(event("read", '{"i":4}', "file unavailable"))), "repeated-tool-failure");
});

test("Breaker rejects malformed evidence and a regressing clock", () => {
  assert.throws(() => createSubagentCircuitBreaker({ ...limits, failureWindow: 2 }, 0), RangeError);
  const clock = createSubagentCircuitBreaker(limits, 10);
  assert.equal(tripReason(clock.observe({ type: "tick", nowMs: 9 })), "invalid-event");
  const counters = createSubagentCircuitBreaker(limits, 0);
  assert.equal(tripReason(counters.observe({ type: "tokens", nowMs: 0, input: -1, output: 0 })), "invalid-event");
  const malformed = createSubagentCircuitBreaker(limits, 0);
  assert.equal(tripReason(malformed.observe({
    type: "tool-failed", nowMs: 0, tool: "read", argumentsJson: "{", errorSignature: "invalid",
  })), "invalid-event");
});

const lex: AuditLexer = function* (source) {
  const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|\s+|[A-Za-z0-9_]+|./g;
  for (const match of source.matchAll(tokens)) {
    const text = match[0];
    yield { text, kind: text.startsWith("//") || text.startsWith("/*") ? "comment" : /^\s+$/.test(text) ? "whitespace" : "code" };
  }
};
const suite = [
  { family: "sum", language: "js", candidateSource: "return x+1;", testSource: "assert(x);" },
  { family: "prod", language: "js", candidateSource: 'return "a // b";', testSource: "assert(y);" },
];
const families = new Map([["sum", "js"], ["prod", "js"]]);

test("Audit digest binds ordered bodies and ignores comments and whitespace outside literal tokens", () => {
  const initial = hashUniqueAuditSuite(suite, families, lex);
  assert.equal(initial.ok, true);
  assert.equal(initial.N, 2);
  assert.equal(initial.N_eff, 2);
  assert.deepEqual(hashUniqueAuditSuite([{ ...suite[0], candidateSource: "return /* cosmetic */ x + 1; " }, suite[1]], families, lex), initial);
  for (const changed of [
    [...suite].reverse(),
    [suite[0], { ...suite[1], candidateSource: 'return "a // c";' }],
  ]) {
    const result = hashUniqueAuditSuite(changed, families, lex);
    assert.equal(result.ok, true);
    assert.notEqual(result.audit_suite_sha256, initial.audit_suite_sha256);
  }
});

test("Cosmetic variants with new labels, incomplete lexing and recycled families are refused", () => {
  const recycled = [{ ...suite[0] }, { ...suite[0], family: "prod", candidateSource: "return x+1; // second" }];
  assert.deepEqual(hashUniqueAuditSuite(recycled, families, lex), { ok: false, reason: "recycled-audit-body" });
  assert.equal(hashUniqueAuditSuite([suite[0], suite[0]], families, lex).ok, false);
  assert.equal(hashUniqueAuditSuite(suite, families, () => []).ok, false);
  assert.equal(hashUniqueAuditSuite(suite, new Map([["prod", "js"]]), lex).ok, false);
});

const owner = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pin = {
  ownerPublicKey: exportEd25519PublicKeyBase64(owner.publicKey),
  verifierRevisionSha256: digest("a"),
  candidateRevision: gitSha("b"),
  sandboxProfileSha256: digest("c"),
};
function signEvidence(domain: string, evidence: unknown, runCount = 3, key = owner.privateKey) {
  return signVerifierReceipt({
    version: 1, command: "isolated-verifier", toolchainVersions: { js: "26.12.0", rust: "1.90.0" },
    exitCode: 0, executedAssertions: 3, verdict: "PASS", runCount, unanimous: true,
    stdoutSha256: hashClaimCapsuleReceiptData([domain, evidence]),
    verifierRevisionSha256: pin.verifierRevisionSha256,
    candidateRevision: pin.candidateRevision,
    sandboxProfileSha256: pin.sandboxProfileSha256,
    recordedAt: "2026-11-30T12:00:01.000Z",
  }, key);
}
const probeOperations = ["filesystem", "network", "exec"] as const;
const probes = ["js", "rust"].flatMap((language) => probeOperations.map((operation) => ({
  language, operation, compileExitCode: 0, reachedSyscall: true,
  denialSource: "os", errno: "EPERM", probeSourceSha256: sha256(`${language}/${operation}`),
})));
const probeSources = new Map(["js", "rust"].map((language) => [language, {
  filesystem: sha256(`${language}/filesystem`), network: sha256(`${language}/network`), exec: sha256(`${language}/exec`),
}]));
const probeEvidence = { audit_suite_sha256: digest("d"), probes };

test("Probe verification requires signed and source-pinned coverage across every declared language", () => {
  const signed = signEvidence("sandbox-probes-v1", probeEvidence);
  assert.deepEqual(verifySandboxProbes(probeEvidence, probeSources, digest("d"), signed, pin), { ok: true, probeCount: 6 });
  assert.equal(verifySandboxProbes(probeEvidence, probeSources, digest("a"), signed, pin).ok, false);
  assert.equal(verifySandboxProbes(probeEvidence, probeSources, digest("d"), signed, { ...pin, candidateRevision: gitSha("d") }).ok, false);
  const edited = { ...probeEvidence, probes: [{ ...probes[0], errno: "EACCES" }, ...probes.slice(1)] };
  assert.deepEqual(verifySandboxProbes(edited, probeSources, digest("d"), signed, pin), {
    ok: false, reason: "untrusted-sandbox-evidence",
  });
});

test("Compile failure, application errors, unattempted calls, missing and duplicate probes cannot qualify", () => {
  for (const probeList of [
    [{ ...probes[0], compileExitCode: 1 }, ...probes.slice(1)],
    [{ ...probes[0], reachedSyscall: false }, ...probes.slice(1)],
    [{ ...probes[0], denialSource: "application" }, ...probes.slice(1)],
    [{ ...probes[0], errno: "ENOENT" }, ...probes.slice(1)],
    [{ ...probes[0], probeSourceSha256: digest("4") }, ...probes.slice(1)],
    probes.slice(1),
    [probes[1], ...probes.slice(1)],
  ]) {
    const evidence = { ...probeEvidence, probes: probeList };
    assert.equal(verifySandboxProbes(evidence, probeSources, digest("d"), signEvidence("sandbox-probes-v1", evidence), pin).ok, false);
  }
});

const nonce = digest("e");
const channel = `ORVLET_WITNESS ${nonce} PASS\n`;
const witness = {
  isolation: { processIsolated: true, closeOnExec: true, childWritable: false, candidateKnowsNonce: false, launcherMode: 0o111 },
  promotion_eligible: true, run_count: 3, channelSha256: sha256(channel),
};

test("Witness requires the parent challenge and pinned Ed25519 owner with binding and at least three runs", () => {
  const signed = signEvidence("isolated-witness-v1", witness);
  assert.deepEqual(verifyIsolatedWitness(witness, channel, nonce, signed, pin), { ok: true });
  assert.equal(verifyIsolatedWitness(witness, channel, digest("f"), signed, pin).ok, false);
  assert.equal(verifyIsolatedWitness(witness, channel, nonce, signEvidence("isolated-witness-v1", witness, 3, other.privateKey), pin).ok, false);
  assert.equal(verifyIsolatedWitness(witness, channel, nonce, signEvidence("isolated-witness-v1", witness, 4), pin).ok, false);
  assert.equal(verifyIsolatedWitness(witness, channel, nonce, signed.receipt, pin).ok, false);
});

test("Duplicated or absent witness markers and compromised isolation fail even with signatures", () => {
  for (const badChannel of [channel + channel, "no witness", `ORVLET_WITNESS forged\n${channel}`]) {
    const changed = { ...witness, channelSha256: sha256(badChannel) };
    assert.equal(verifyIsolatedWitness(changed, badChannel, nonce, signEvidence("isolated-witness-v1", changed), pin).ok, false);
  }
  for (const changed of [
    { ...witness, promotion_eligible: false },
    { ...witness, run_count: 2 },
    ...[{ processIsolated: false }, { closeOnExec: false }, { childWritable: true },
      { candidateKnowsNonce: true }, { launcherMode: 0o711 }].map((value) => ({
      ...witness, isolation: { ...witness.isolation, ...value },
    })),
  ]) {
    assert.equal(verifyIsolatedWitness(changed, channel, nonce, signEvidence("isolated-witness-v1", changed, changed.run_count), pin).ok, false);
  }
});

const legacyPolicy = { maxPld: 2, maxNeural: 3 };
const decodingPolicy = { ...legacyPolicy, swapAlternate: true };
const policyDigest = (policy: unknown) => {
  const resolved = resolveSpeculativePolicy(policy);
  assert.ok(resolved.ok);
  return resolved.digest;
};

test("V1 preserves the omitted flag digest and V2 binds both explicit flag values", () => {
  const v1 = resolveSpeculativePolicy(legacyPolicy);
  const v2 = resolveSpeculativePolicy({ swapAlternate: false, maxNeural: 3, maxPld: 2 });
  const swapped = resolveSpeculativePolicy(decodingPolicy);
  assert.ok(v1.ok && v2.ok && swapped.ok);
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.deepEqual(v1.policy, v2.policy);
  assert.equal(v1.digest, hashClaimCapsuleReceiptData(legacyPolicy));
  assert.notEqual(v1.digest, v2.digest);
  assert.notEqual(v2.digest, swapped.digest);
  assert.equal(resolveSpeculativePolicy({ ...decodingPolicy, maxPld: -1 }).ok, false);
});

type Proposal = "token" | "eos" | "swapped-alternate";
const reachabilityRound = (proposals: Proposal[], source = "neural") => ({ source, proposals });

test("A swapped alternate can produce only terminal EOS, never later matches or length finish", () => {
  const row = {
    policySha256: policyDigest(decodingPolicy), budget: 4, rounds: [reachabilityRound(["swapped-alternate"])],
    emitted: 1, accepted: 1, swaps: 1, alternateHits: 1, finish: "eos",
  };
  assert.deepEqual(validateSpeculativeReachability(row, decodingPolicy), { ok: true });
  for (const impossible of [
    { ...row, budget: 1, finish: "length" },
    { ...row, rounds: [...row.rounds, reachabilityRound(["token"])], emitted: 3, accepted: 2 },
    { ...row, rounds: [reachabilityRound(["swapped-alternate", "token"])], emitted: 2, accepted: 2 },
    { ...row, policySha256: policyDigest(legacyPolicy) },
  ]) assert.equal(validateSpeculativeReachability(impossible, decodingPolicy).ok, false);
  assert.equal(validateSpeculativeReachability({ ...row, policySha256: policyDigest(legacyPolicy) }, legacyPolicy).ok, false);
});

test("Reachability DP matches exhaustive token-by-token simulation over small multi-round panels", () => {
  const drafts: Proposal[][] = [[], ["token"], ["eos"], ["swapped-alternate"], ["token", "eos"], ["swapped-alternate", "token"]];
  const policySha256 = policyDigest(decodingPolicy);
  for (const first of drafts) {
    for (const second of drafts) {
      const panel = [first, second];
      const rounds = [reachabilityRound(first, "pld"), reachabilityRound(second)];
      for (let budget = 1; budget <= 4; budget++) {
        const reachable = new Set<string>();
        function simulate(round: number, draftIndex: number, emitted: number, accepted: number, swaps: number, hits: number) {
          const proposal = panel[round]?.[draftIndex];
          const verdicts = ["target-token", "target-eos", "agree"];
          for (const verdict of verdicts) {
            if (verdict === "agree" && proposal === undefined) continue;
            if (verdict === "target-eos" && (proposal === "eos" || proposal === "swapped-alternate")) continue;
            const match = verdict === "agree";
            const newSwaps = swaps + (proposal === "swapped-alternate" ? 1 : 0);
            const newHits = hits + (match && proposal === "swapped-alternate" ? 1 : 0);
            const newAccepted = accepted + (match ? 1 : 0);
            const newEmitted = emitted + 1;
            const eos = verdict === "target-eos" || match && proposal !== "token";
            if (eos || newEmitted === budget) {
              if (round === panel.length - 1) {
                reachable.add(`${newEmitted}:${newAccepted}:${newSwaps}:${newHits}:${eos ? "eos" : "length"}`);
              }
            } else if (match) simulate(round, draftIndex + 1, newEmitted, newAccepted, newSwaps, newHits);
            else if (round + 1 < panel.length) simulate(round + 1, 0, newEmitted, newAccepted, newSwaps, newHits);
          }
        }
        simulate(0, 0, 0, 0, 0, 0);
        for (let emitted = 1; emitted <= budget; emitted++) {
          for (let accepted = 0; accepted <= emitted; accepted++) {
            for (let swaps = 0; swaps <= 2; swaps++) {
              for (const alternateHits of [0, 1]) {
                for (const finish of ["eos", "length"]) {
                  const row = { policySha256, budget, rounds, emitted, accepted, swaps, alternateHits, finish };
                  assert.equal(validateSpeculativeReachability(row, decodingPolicy).ok,
                    reachable.has(`${emitted}:${accepted}:${swaps}:${alternateHits}:${finish}`), JSON.stringify(row));
                }
              }
            }
          }
        }
      }
    }
  }
});

function stageFixture() {
  const files = new Map([
    ["config.json", Buffer.from('{"shortlist_k":128}')],
    ["model.safetensors", Buffer.from("fixture weights")],
  ]);
  const pins = new Map([...files].map(([path, bytes]) => [path, {
    sha256: sha256(bytes), storage: path.endsWith(".json") ? "git" as const : "lfs" as const,
  }]));
  const config = { shortlistPath: "config.json", shortlist_k: 128, entrypoints: ["config.json"] };
  return { files, pins, config };
}

test("Staging captures all source bytes before validation and returns mutation-isolated copies", () => {
  const { files, pins, config } = stageFixture();
  const stage = validateStagingSnapshot(files, pins, config, (snapshot) => {
    files.get("config.json")!.fill(0);
    files.set("injected.py", Buffer.from("unexpected"));
    snapshot.read("model.safetensors")!.fill(0);
    return true;
  });
  assert.ok(stage.ok);
  assert.equal(Buffer.from(stage.snapshot.read("config.json")!).toString(), '{"shortlist_k":128}');
  assert.equal(Buffer.from(stage.snapshot.read("model.safetensors")!).toString(), "fixture weights");
  assert.equal(stage.snapshot.read("injected.py"), undefined);
  assert.equal(stage.snapshot.shortlist_k, 128);
});

test("Staging rejects unpinned bytes, shortlist drift, invalid paths, missing entrypoints and imports", () => {
  const { files, pins, config } = stageFixture();
  const validImports = () => true;
  assert.equal(validateStagingSnapshot(files, pins, { ...config, shortlist_k: 0 }, validImports).ok, false);
  assert.equal(validateStagingSnapshot(files, pins, { ...config, entrypoints: ["missing.py"] }, validImports).ok, false);
  assert.equal(validateStagingSnapshot(files, pins, config, () => false).ok, false);
  assert.equal(validateStagingSnapshot(files, pins, config, () => { throw new Error("missing import"); }).ok, false);
  const late = new Map(files).set("late.json", Buffer.from("{}"));
  assert.equal(validateStagingSnapshot(late, pins, config, validImports).ok, false);
  assert.equal(validateStagingSnapshot(new Map(files).set("../outside.json", Buffer.from("{}")), pins, config, validImports).ok, false);
  files.set("config.json", Buffer.from('{"shortlist_k":0}'));
  assert.equal(validateStagingSnapshot(files, pins, config, validImports).ok, false);
});

test("Hub verification compares ordinary Git blobs and both LFS digest and pointer blob at the pinned commit", () => {
  const { files, pins, config } = stageFixture();
  const stage = validateStagingSnapshot(files, pins, config, () => true);
  assert.ok(stage.ok);
  const blob = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const weights = files.get("model.safetensors")!;
  const lfs = { sha256: sha256(weights) };
  const pointer = Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${lfs.sha256}\nsize ${weights.length}\n`);
  const tree = [
    { path: "config.json", blob_id: blob(files.get("config.json")!) },
    { path: "model.safetensors", blob_id: blob(pointer), lfs },
  ];
  const release = { revision: gitSha("f"), snapshotSha256: stage.snapshot.snapshotSha256 };
  const commit = { revision: release.revision, files: tree };
  assert.deepEqual(verifyHubCommit(stage.snapshot, commit, release, release.revision), { ok: true, revision: release.revision });
  assert.equal(verifyHubCommit(stage.snapshot, commit, release, undefined).ok, true);
  assert.equal(verifyHubCommit(stage.snapshot, commit, { ...release, snapshotSha256: digest("f") }, undefined).ok, false);
  assert.equal(verifyHubCommit({ ...stage.snapshot }, commit, release, undefined).ok, false);
  assert.equal(verifyHubCommit(stage.snapshot, commit, release, "").ok, false);
  assert.equal(verifyHubCommit(stage.snapshot, commit, release, "main").ok, false);
  for (const changedTree of [
    [{ ...tree[0], blob_id: gitSha("d") }, tree[1]],
    [tree[0], { ...tree[1], blob_id: gitSha("e") }],
    [tree[0], { ...tree[1], lfs: { sha256: digest("d") } }],
    [tree[0]], [tree[0], tree[0]],
  ]) assert.equal(verifyHubCommit(stage.snapshot, { ...commit, files: changedTree }, release, undefined).ok, false);
});

function capsuleFixture() {
  const registration = {
    registered_at: "2026-11-30T12:00:00Z",
    dataset_slice_sha256: digest("a"),
    positive_control: "positive",
    known_dirty_mutants: ["mutant"],
    teacher_baseline: "teacher",
    stage_snapshot_shas: { frozen: digest("b") },
    rerun_command: "node evaluate",
    fixed_work_tokens: 100,
  };
  const receipts = ["positive", "mutant", "teacher"].map((control, index) => ({
    recorded_at: `2026-11-30T12:00:0${index + 1}.000Z`,
    receipt_sha256: digest(String(index + 1)),
    stage: "frozen", stage_snapshot_sha256: digest("b"),
    dataset_slice_sha256: digest("a"),
    control, outcome: control === "mutant" ? "killed" : "passed",
    unprivileged: control === "teacher", contention_samples: 0, work_tokens: 100, ms_per_token: 1,
  }));
  const corrections = [{
    recorded_at: "2026-11-30T12:00:04.000Z", reason: "Clarified the result", receipt_sha256: receipts[0]!.receipt_sha256,
  }];
  return { pre_registered_capsule: registration, receipts, corrections };
}
function receiptPins(receipts: ReturnType<typeof capsuleFixture>["receipts"]) {
  return new Map(receipts.map(({ receipt_sha256, ...header }) => [receipt_sha256, hashClaimCapsuleReceiptData(header)]));
}

test("Pre-registration rejects absent positive/mutant controls, late registration, and privileged or wrong-slice teacher", () => {
  const capsule = capsuleFixture();
  const registered = hashClaimCapsuleReceiptData(capsule.pre_registered_capsule);
  const pinned = receiptPins(capsule.receipts);
  assert.equal(validatePreRegisteredCapsule(capsule, registered, pinned).ok, true);
  assert.equal(validatePreRegisteredCapsule(capsule, digest("d"), pinned).ok, false);
  const changes = [
    [0, { recorded_at: capsule.pre_registered_capsule.registered_at }],
    [0, { control: "unknown" }],
    [1, { outcome: "passed" }],
    [2, { unprivileged: false }],
    [2, { dataset_slice_sha256: digest("9") }],
    [2, { stage_snapshot_sha256: digest("9") }],
    [2, { contention_samples: 1 }],
    [2, { work_tokens: 101 }],
  ] as const;
  for (const [index, change] of changes) {
    const receipts = capsule.receipts.map((receipt, i) => i === index ? { ...receipt, ...change } : receipt);
    assert.equal(validatePreRegisteredCapsule({ ...capsule, receipts }, registered, receiptPins(receipts)).ok, false);
  }
  const rewritten = capsule.receipts.map((receipt) => ({ ...receipt, ms_per_token: 0.5 }));
  assert.equal(validatePreRegisteredCapsule({ ...capsule, receipts: rewritten }, registered, pinned).ok, false);
});

test("Corrections may append in order but cannot replace, reorder, or truncate previous entries", () => {
  const capsule = capsuleFixture();
  const registered = hashClaimCapsuleReceiptData(capsule.pre_registered_capsule);
  const pinned = receiptPins(capsule.receipts);
  const initial = validatePreRegisteredCapsule(capsule, registered, pinned);
  assert.ok(initial.ok);
  const prior = { capsule, sha256: initial.sha256 };
  const later = { ...capsule.corrections[0]!, recorded_at: "2026-11-30T12:00:05.000Z", reason: "Added audit context" };
  const appended = { ...capsule, corrections: [...capsule.corrections, later] };
  assert.equal(validatePreRegisteredCapsule(appended, registered, pinned, prior).ok, true);
  for (const corrections of [[], [later], [later, ...capsule.corrections], [{ ...capsule.corrections[0]!, reason: "overwrite" }]]) {
    assert.equal(validatePreRegisteredCapsule({ ...capsule, corrections }, registered, pinned, prior).ok, false);
  }
  assert.equal(validatePreRegisteredCapsule(appended, registered, pinned, { ...prior, sha256: digest("9") }).ok, false);
});

const toolsJson = JSON.stringify([
  { type: "function", function: { name: "run_pytest", parameters: { type: "object", required: ["path"] } } },
  { name: "edit_files_batch" },
  { name: "read_file" },
]);
const toolArgs = z.strictObject({ path: z.string(), extra: z.number().optional() });
const episode = () => createAgentEpisodeGuard(toolsJson, [
  { name: "Read", maxDispatches: 1, toolCaps: { read_file: 1 } },
  { name: "Edit", maxDispatches: 20, toolCaps: { edit_files_batch: 2, run_pytest: 20 } },
  { name: "Verify", maxDispatches: 2, toolCaps: { run_pytest: 2 } },
], ["edit_files_batch"]);

test("Token-zero tools hold one canonical byte sequence and detect reordering and nested schema mutation", () => {
  const guard = episode();
  const initial = guard.toolsForTurn(toolsJson);
  const tools = JSON.parse(toolsJson);
  assert.equal(guard.toolsSha256, sha256(initial));
  assert.equal(guard.toolsForTurn(JSON.stringify(tools, null, 2)), initial);
  assert.equal(guard.advancePhase("Edit"), true);
  assert.equal(guard.toolsForTurn(toolsJson), initial);
  assert.throws(() => guard.toolsForTurn(JSON.stringify([...tools].reverse())));
  assert.throws(() => guard.toolsForTurn(JSON.stringify(tools.slice(1))));
  tools[0].function.parameters.required.push("extra");
  assert.throws(() => guard.toolsForTurn(JSON.stringify(tools)));
});

test("Dispatch checks phases, counts admitted calls, and reports remaining cap", () => {
  const guard = episode();
  assert.equal(guard.advancePhase("Verify"), false);
  assert.equal(guard.dispatch("edit_files_batch", '{"path":"one"}', toolArgs).status, "refused");
  assert.equal(guard.dispatch("read_file", '{"x":2}', toolArgs).status, "refused");
  const read = guard.dispatch("read_file", '{"path":"one"}', toolArgs);
  assert.equal(read.status, "admitted");
  assert.equal(read.remaining, 0);
  assert.match(read.notice, /^0 calls remaining/);
  assert.equal(guard.advancePhase("Edit"), false);
  assert.equal(guard.complete(read.ticket, "success"), true);
  assert.equal(guard.dispatch("read_file", '{"path":"two"}', toolArgs).status, "refused");
  assert.equal(guard.advancePhase("Edit"), true);
  assert.equal(guard.dispatch("read_file", '{"path":"three"}', toolArgs).status, "refused");
});

test("run_pytest deduplicates canonical arguments until an edit and never clears a zero-edit stall", () => {
  const guard = episode();
  assert.equal(guard.advancePhase("Edit"), true);
  const first = guard.dispatch("run_pytest", '{"path":"a","extra":1}', toolArgs);
  assert.equal(first.status, "admitted");
  assert.equal(guard.complete(first.ticket, "edited"), false);
  assert.equal(guard.complete(first.ticket, "success"), true);
  assert.equal(guard.dispatch("run_pytest", '{ "extra":1, "path": "a"}', toolArgs).status, "refused");
  assert.equal(guard.temperature(0), 0.25);
  assert.equal(guard.temperature(0.5), 0.5);
  const second = guard.dispatch("run_pytest", '{"path":"b"}', toolArgs);
  assert.equal(second.status, "admitted");
  assert.equal(guard.complete(second.ticket, "success"), true);
  assert.equal(guard.state().stallStreak, 1);

  const change = guard.dispatch("edit_files_batch", '{"path":"a"}', toolArgs);
  assert.equal(change.status, "admitted");
  assert.equal(guard.complete(change.ticket, "edited"), true);
  assert.equal(guard.complete(change.ticket, "edited"), false);
  assert.equal(guard.state().editEpoch, 1);
  assert.equal(guard.state().stallStreak, 0);
  assert.equal(guard.temperature(0), 0);
  assert.equal(guard.dispatch("run_pytest", '{"path":"a","extra":1}', toolArgs).status, "admitted");
});

test("Eight zero-edit refusals abort and late tool completions cannot reopen the episode", () => {
  const guard = episode();
  guard.advancePhase("Edit");
  const running = guard.dispatch("run_pytest", '{"path":"a"}', toolArgs);
  assert.equal(running.status, "admitted");
  for (let count = 1; count <= 8; count++) {
    const decision = guard.dispatch("run_pytest", '{"path":"a"}', toolArgs);
    assert.equal(decision.status, count === 8 ? "aborted" : "refused");
    assert.equal(decision.stallStreak, count);
  }
  assert.equal(guard.complete(running.ticket, "success"), false);
  assert.equal(guard.dispatch("run_pytest", '{"path":"b"}', toolArgs).status, "aborted");
  assert.equal(guard.advancePhase("Verify"), false);
});

test("Ignored input fields and schema defaults cannot bypass tool deduplication", () => {
  const guard = episode();
  guard.advancePhase("Edit");
  const schema = z.object({ path: z.string(), extra: z.number().default(1) });
  const first = guard.dispatch("run_pytest", '{"path":"a"}', schema);
  assert.equal(first.status, "admitted");
  assert.deepEqual(first.value, { path: "a", extra: 1 });
  assert.equal(guard.complete(first.ticket, "success"), true);
  assert.equal(guard.dispatch("run_pytest", '{"path":"a","extra":1,"ignored":true}', schema).status, "refused");
});

test("Malformed JSON and schema mismatch are explicit and never silently coerce arguments", () => {
  for (const input of ["{", "", '{"path":"a","extra":1e400}', `{"path":${"[".repeat(70)}"a"${"]".repeat(70)}}`]) {
    const result = parseToolArguments(input, toolArgs);
    assert.equal(result.ok, false);
    assert.equal(result.code, "malformed-json");
  }
  for (const input of ["null", "[]", "true", "{}", '{"path":"a","secret":"fixture"}']) {
    const result = parseToolArguments(input, toolArgs);
    assert.equal(result.ok, false);
    assert.equal(result.code, "invalid-arguments");
    assert.doesNotMatch(result.message, /fixture/);
  }
  assert.deepEqual(parseToolArguments('{"path":"a"}', toolArgs), { ok: true, value: { path: "a" } });
});

test("Intra-episode reasoning is verbatim and visible or cross-turn replay strips hidden thinking", () => {
  const message = { content: "<think> private <think>nested</think> end </think>Answer", reasoning_content: "  planning\n" };
  assert.deepEqual(reasoningForReplay(message, true), message);
  assert.deepEqual(reasoningForReplay(message, false), { content: "Answer" });
  for (const text of ["<think>hidden</think>", "<THINK>unfinished", "private</think>", "  <think>one</think>  "]) {
    assert.equal(sanitizeThinkOnlyReply(text), "");
  }
  assert.equal(sanitizeThinkOnlyReply("A<think>private</think>B<think>discard"), "AB");
});

const edit = (path: string, search: string, replace: string) => ({ path, search, replace });
const fileFixture = () => new Map([["one.ts", "const a = (1);\n"], ["two.json", '{"n":2}']]);
function validateFixtureAst(path: string, source: string): boolean {
  if (!path.endsWith(".ts")) return true;
  const parsed = ts.transpileModule(source, { fileName: path, reportDiagnostics: true });
  return !parsed.diagnostics?.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
}

test("Batch edits stage cumulatively and publish a complete independent multi-file snapshot", () => {
  const files = fileFixture();
  const visited: string[] = [];
  const staged = editFilesBatch(files, [
    edit("one.ts", "(1)", "(3)"), edit("one.ts", "(3)", "(4)"),
    edit("two.json", '"n":2', '"n":5'),
  ], (path, source) => { visited.push(path); return validateFixtureAst(path, source); });
  assert.ok(staged.ok);
  assert.deepEqual(staged.changedPaths, ["one.ts", "two.json"]);
  assert.deepEqual(visited, staged.changedPaths);
  assert.equal(staged.files.get("one.ts"), "const a = (4);\n");
  assert.equal(staged.files.get("two.json"), '{"n":5}');
  assert.deepEqual(files, fileFixture());
});

test("A bad match, unbalanced edit, invalid JSON or AST rejection rolls back the entire batch", () => {
  const files = fileFixture();
  const prefix = [edit("one.ts", "(1)", "(2)")];
  const failures = [
    [...prefix, edit("two.json", "absent", "x")],
    [...prefix, edit("two.json", "2", "")],
    [...prefix, edit("one.ts", "(2)", "(2]")],
    [...prefix, edit("one.ts", "(2)", "/* missing end")],
    [...prefix, edit("../two.json", "2", "3")],
    [edit("one.ts", "(1)", "(2)+(2)"), edit("one.ts", "(2)", "(3)")],
  ];
  for (const edits of failures) {
    assert.equal(editFilesBatch(files, edits, validateFixtureAst).ok, false);
    assert.deepEqual(files, fileFixture());
  }
  assert.deepEqual(editFilesBatch(files, prefix, () => false), { ok: false, reason: "invalid-syntax" });
  assert.deepEqual(editFilesBatch(files, prefix, () => { throw new Error("invalid AST"); }), { ok: false, reason: "invalid-syntax" });
  assert.deepEqual(editFilesBatch(files, [edit("one.ts", "(1)", "(1)")]), { ok: false, reason: "no-change" });
  assert.equal(editFilesBatch(files, [edit("one.ts", "(1)", "1 +")], validateFixtureAst).ok, false);
  assert.equal(editFilesBatch(files, prefix).ok, false);
  assert.equal(editFilesBatch(new Map([["doc.txt", "(word)"]]), [edit("doc.txt", ")", "]")]).ok, false);
  assert.ok(editFilesBatch(files, [edit("one.ts", "(1)", '("[") /* } */')], validateFixtureAst).ok);
});

test("Trailing SEARCH/REPLACE parsing keeps only a complete suffix outside JSON", () => {
  const block = "one.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE\n";
  const remove = "two.json\n<<<<<<< SEARCH\n2\n=======\n>>>>>>> REPLACE";
  assert.deepEqual(harvestTrailingSearchReplace(JSON.stringify({ hint: block }) + "\n" + block + remove), {
    ok: true, edits: [edit("one.ts", "const x = 1;", "const x = 2;"), edit("two.json", "2", "")],
  });
  assert.deepEqual(harvestTrailingSearchReplace("one.ts\r\n<<<<<<< SEARCH\r\na\r\nb\r\n=======\r\nc\r\n>>>>>>> REPLACE\r\n"), {
    ok: true, edits: [edit("one.ts", "a\r\nb", "c")],
  });
  for (const input of [
    JSON.stringify({ hint: block }), block + "misleading prose", "{ malformed }\n" + block,
    block + "two.json\n<<<<<<< SEARCH\n2\n=======\n3",
    block.replace("one.ts", "../one.ts"), block.replace("const x = 1;", ""),
    "one.ts\n<<<<<<< SEARCH\nx\n" + "=======\n".repeat(10_000),
  ]) assert.equal(harvestTrailingSearchReplace(input).ok, false);
});

test("Observation compaction starts in the middle, preserves other messages and caps tool characters", () => {
  const messages = [
    { role: "user", content: "Request" },
    { role: "tool", content: "first" },
    { role: "assistant", content: "Continue" },
    { role: "tool", content: "start" + "a".repeat(72_000) + "end" },
    { role: "tool", content: "last" },
  ];
  const output = compactMiddleObservations(messages);
  assert.deepEqual(output.slice(0, 3), messages.slice(0, 3));
  assert.deepEqual(output.at(-1), messages.at(-1));
  assert.match(output[3]!.content, /^start[\s\S]+\[Observation text omitted\][\s\S]+end$/);
  assert.equal(output.filter((item) => item.role === "tool").reduce((sum, item) => sum + item.content.length, 0), 72_000);
  assert.equal(messages[3]!.content.length, 72_008);
  assert.equal(compactMiddleObservations([{ role: "tool", content: "x".repeat(90_000) }])[0]!.content.length, 72_000);
});

test("Repository test verdict distinguishes test discovery, failures and a genuine passing run", () => {
  assert.deepEqual(repositoryTestVerdict(0, 0, 0), { repo_tests_ran: 0, repo_tests_ok: false });
  assert.deepEqual(repositoryTestVerdict(2, 0, 0), { repo_tests_ran: 2, repo_tests_ok: true });
  assert.equal(repositoryTestVerdict(2, 1, 1).repo_tests_ok, false);
  assert.equal(repositoryTestVerdict(2, 0, 1).repo_tests_ok, false);
  assert.throws(() => repositoryTestVerdict(1, 2, 0), RangeError);
});

const baseSha = gitSha("a");
const patchSha = gitSha("b");
const checkSha = digest("d");
const runEvidence = (revision: string, result: string) => ({
  revision, checkSha256: checkSha, result, cleanCheckout: true, assertionsRan: 1,
});

test("Verify-Loop accepts only a clean pinned base assertion failure followed by a patch pass", () => {
  const loop = createVerifyLoop(baseSha, 100);
  const base = loop.begin(100, patchSha, checkSha);
  assert.equal(base.kind, "run-base");
  assert.equal(base.revision, baseSha);
  assert.equal(base.remainingMs, 180_000);
  const patch = loop.report(200, base.ticket, runEvidence(baseSha, "assertion-failed"));
  assert.equal(patch.kind, "run-patch");
  assert.equal(patch.revision, patchSha);
  assert.equal(patch.remainingMs, 179_900);
  assert.equal(loop.report(150, base.ticket, runEvidence(baseSha, "assertion-failed")).kind, "stale");
  assert.equal(loop.report(250, patch.ticket, runEvidence(patchSha, "pass")).kind, "verified");
  assert.equal(loop.begin(300, patchSha, checkSha).kind, "verified");
});

test("Verify-Loop rejects passes on base, infra failures, dirty runs or altered commands and caps retries", () => {
  const loop = createVerifyLoop(baseSha, 0);
  assert.equal(loop.begin(0, baseSha, checkSha).kind, "invalid");
  for (const [index, bad] of [
    runEvidence(baseSha, "pass"),
    runEvidence(baseSha, "infrastructure-failed"),
    { ...runEvidence(baseSha, "assertion-failed"), cleanCheckout: false },
  ].entries()) {
    const base = loop.begin(index, patchSha, checkSha);
    assert.equal(base.kind, "run-base");
    assert.equal(base.attempt, index + 1);
    assert.equal(loop.report(index, base.ticket, bad).kind, index === 2 ? "exhausted" : "retry");
  }
  assert.equal(loop.begin(5, patchSha, checkSha).kind, "exhausted");
  for (const patchEvidence of [
    { ...runEvidence(patchSha, "pass"), checkSha256: digest("e") },
    { ...runEvidence(patchSha, "pass"), assertionsRan: 0 },
    runEvidence(baseSha, "pass"),
  ]) {
    const fresh = createVerifyLoop(baseSha, 0, 1);
    const base = fresh.begin(0, patchSha, checkSha);
    assert.equal(base.kind, "run-base");
    const patch = fresh.report(1, base.ticket, runEvidence(baseSha, "assertion-failed"));
    assert.equal(patch.kind, "run-patch");
    assert.equal(fresh.report(2, patch.ticket, patchEvidence).kind, "exhausted");
  }
  assert.throws(() => createVerifyLoop(baseSha, 0, 4), RangeError);
});

test("Verify-Loop shares one deadline across attempts and ignores a pass at the exact deadline", () => {
  const loop = createVerifyLoop(baseSha, 0);
  const first = loop.begin(0, patchSha, checkSha);
  assert.equal(first.kind, "run-base");
  assert.equal(loop.report(100_000, first.ticket, runEvidence(baseSha, "timeout")).kind, "retry");
  const second = loop.begin(100_001, patchSha, checkSha);
  assert.equal(second.kind, "run-base");
  assert.equal(second.remainingMs, 79_999);
  const patch = loop.report(179_999, second.ticket, runEvidence(baseSha, "assertion-failed"));
  assert.equal(patch.kind, "run-patch");
  assert.equal(patch.remainingMs, 1);
  assert.equal(loop.report(180_000, patch.ticket, runEvidence(patchSha, "pass")).kind, "timed-out");
});
