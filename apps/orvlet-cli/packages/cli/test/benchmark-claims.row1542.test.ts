// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/benchmark-claims.row1542.test.ts
// Preregistered benchmark claims (specs/benchmark-claims.md, ledger row 1542): a frozen rule replayed on
// raw receipts; edited/backdated rules, missing or failed controls, undeclared exclusions and hash
// gaps never produce a valid verdict; corrections keep the original number and a successor link.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { canonicalJson } from "@orvlet/shared/benchmark-claims";
import { runClaimCommand } from "../src/claim-command.ts";
import { sha256 } from "../src/claim-store.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

const REGISTERED = "2026-10-10T12:00:00.000Z";
const CHIP = "Apple M5 Max";
const MODEL = "lmstudio-community/Qwen3-0.6B-GGUF";
const CONTROL_MODEL = "ggml-org/tinyllamas-stories260K-GGUF";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

function rule(overrides: Record<string, unknown> = {}) {
  return {
    object: "orvlet.benchmark-claim-registration",
    version: 1,
    claimId: "qwen-decode",
    claim: "Qwen3 0.6B decodes at least 100 tokens per second on this Mac.",
    metric: "generationTokensPerSecond",
    statistic: "median",
    direction: "atLeast",
    threshold: 100,
    margin: 5,
    minimumSamples: 3,
    environment: { chip: CHIP, modelId: MODEL, promptTokens: 128, maxTokens: 32 },
    exclusions: [{ id: "warmup", kind: "leadingRuns", count: 1 }],
    controls: [{ id: "tiny", description: "A tiny model must be fast on this instrument.", metric: "generationTokensPerSecond", direction: "atLeast", threshold: 500, modelId: CONTROL_MODEL }],
    ...overrides,
  };
}

function receipt(createdAt: string, rates: readonly number[], model = MODEL) {
  return `${JSON.stringify({
    object: "orvlet.benchmark",
    version: "test",
    createdAt,
    machine: { chip: CHIP, memoryBytes: 137438953472, osVersion: "27.0" },
    model: { id: model, format: "gguf", weightsBytes: 1, contextTokens: 4096, kvBits: 16 },
    settings: { promptTokens: 128, maxTokens: 32, runs: rates.length, temperature: 0, followUp: false },
    runs: rates.map((rate) => ({ promptTokens: 128, cachedTokens: 0, outputTokens: 32, timeToFirstTokenMs: 10, promptTokensPerSecond: 1000, generationTokensPerSecond: rate, durationMs: 400 })),
    summary: { medianTimeToFirstTokenMs: 10, medianPromptTokensPerSecond: 1000 },
  }, null, 2)}\n`;
}

async function project(t: test.TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-claims-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let clock = new Date(REGISTERED);
  const run = async (...argv: string[]) => {
    const stdout = capture();
    const stderr = capture();
    const code = await runClaimCommand({ argv, stdout: stdout.stream, stderr: stderr.stream, cwd, version: "test", now: () => clock });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const file = async (name: string, text: string) => {
    await writeFile(join(cwd, name), text);
    return name;
  };
  const dir = join(cwd, ".orvlet", "claims", "qwen-decode");
  const setup = async (overrides: Record<string, unknown> = {}) => {
    assert.equal((await run("register", await file("rule.json", JSON.stringify(rule(overrides))))).code, 0);
    clock = new Date("2026-10-10T13:00:00.000Z");
  };
  const add = async (name: string, text: string, control?: string) => {
    const result = await run("add-receipt", "qwen-decode", await file(name, text), ...(control ? ["--control", control] : []));
    assert.equal(result.code, 0, result.err);
    return result.out.match(/[0-9a-f]{64}/u)![0];
  };
  const verify = async () => {
    const result = await run("verify", "qwen-decode", "--json");
    return { code: result.code, report: JSON.parse(result.out) as { verdict: string; value: number | null; includedSamples: number; reasons: string[] } };
  };
  const writable = async (path: string, text: string) => {
    await chmod(path, 0o644);
    await writeFile(path, text);
  };
  return { cwd, dir, run, add, setup, verify, writable, setClock: (value: string) => (clock = new Date(value)) };
}

async function validProject(t: test.TestContext) {
  const p = await project(t);
  await p.setup();
  await p.add("a.json", receipt("2026-10-10T12:30:00Z", [10, 120, 130]));
  await p.add("b.json", receipt("2026-10-10T12:31:00Z", [11, 125, 128]));
  await p.add("control.json", receipt("2026-10-10T12:20:00Z", [900, 950], CONTROL_MODEL), "tiny");
  return p;
}

function hasReason(report: { reasons: string[] }, pattern: RegExp) {
  assert.ok(report.reasons.some((reason) => pattern.test(reason)), `expected ${pattern} in ${JSON.stringify(report.reasons)}`);
}

test("claim is a light command", () => {
  assert.equal(isLightCommandInvocation(["claim", "show", "x"]), true);
});

test("a frozen rule is replayed on raw receipts with declared exclusions only", async (t) => {
  const p = await validProject(t);
  const { code, report } = await p.verify();
  assert.equal(code, 0);
  assert.equal(report.verdict, "supported");
  assert.equal(report.includedSamples, 4); // the warm-up run of each receipt is excluded by the declared rule
  assert.equal(report.value, 126.5);
  const registration = await readFile(join(p.dir, "registration.json"), "utf8");
  assert.equal(JSON.parse(registration).registeredAt, REGISTERED);
  assert.equal(registration, canonicalJson(JSON.parse(registration)));
  assert.match((await p.run("register", "rule.json")).err, /already registered; a frozen rule is never replaced/u);
});

test("refuted and inconclusive are distinct", async (t) => {
  const refuted = await project(t);
  await refuted.setup();
  await refuted.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 60, 70, 80]));
  await refuted.add("c.json", receipt("2026-10-10T12:20:00Z", [900], CONTROL_MODEL), "tiny");
  assert.deepEqual([(await refuted.verify()).code, (await refuted.verify()).report.verdict], [1, "refuted"]);

  const close = await project(t);
  await close.setup();
  await close.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 98, 102, 103]));
  await close.add("c.json", receipt("2026-10-10T12:20:00Z", [900], CONTROL_MODEL), "tiny");
  const near = await close.verify();
  assert.deepEqual([near.code, near.report.verdict], [1, "inconclusive"]);

  const few = await project(t);
  await few.setup();
  await few.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 300]));
  await few.add("c.json", receipt("2026-10-10T12:20:00Z", [900], CONTROL_MODEL), "tiny");
  const short = await few.verify();
  assert.equal(short.report.verdict, "inconclusive");
  hasReason(short.report, /1 samples remain after declared exclusions; the rule requires 3/u);
});

test("an edited or backdated rule cannot produce a valid verdict", async (t) => {
  const edited = await validProject(t);
  const path = join(edited.dir, "registration.json");
  const original = JSON.parse(await readFile(path, "utf8"));
  await edited.writable(path, canonicalJson({ ...original, threshold: 10 }));
  const after = await edited.verify();
  assert.deepEqual([after.code, after.report.verdict, after.report.value], [3, "invalid", null]);
  hasReason(after.report, /edited after it was frozen/u);

  // Backdated with a consistently rewritten lock hash: the recorded time still differs.
  const backdated = await validProject(t);
  const text = canonicalJson({ ...original, registeredAt: "2026-10-01T00:00:00.000Z" });
  await backdated.writable(join(backdated.dir, "registration.json"), text);
  const lock = JSON.parse(await readFile(join(backdated.dir, "registration.lock.json"), "utf8"));
  await backdated.writable(join(backdated.dir, "registration.lock.json"), canonicalJson({ ...lock, registrationSha256: sha256(text) }));
  hasReason((await backdated.verify()).report, /backdated: registeredAt 2026-10-01T00:00:00.000Z differs/u);

  // A rule registered after the data existed is not preregistered.
  const late = await project(t);
  await late.setup();
  await late.add("a.json", receipt("2026-10-10T11:00:00Z", [1, 200, 200, 200]));
  await late.add("c.json", receipt("2026-10-10T12:20:00Z", [900], CONTROL_MODEL), "tiny");
  const lateReport = (await late.verify()).report;
  assert.equal(lateReport.verdict, "invalid");
  hasReason(lateReport, /measured at 2026-10-10T11:00:00Z, before the rule was registered/u);

  const missingLock = await validProject(t);
  await unlink(join(missingLock.dir, "registration.lock.json"));
  hasReason((await missingLock.verify()).report, /lock is missing/u);
});

test("missing, unrun and failed controls make the verdict invalid", async (t) => {
  const unrun = await project(t);
  await unrun.setup();
  await unrun.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 200, 200, 200]));
  const unrunReport = (await unrun.verify()).report;
  assert.equal(unrunReport.verdict, "invalid");
  hasReason(unrunReport, /Control tiny was not run/u);

  const failed = await project(t);
  await failed.setup();
  await failed.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 200, 200, 200]));
  await failed.add("c.json", receipt("2026-10-10T12:20:00Z", [100, 120], CONTROL_MODEL), "tiny");
  hasReason((await failed.verify()).report, /Control tiny failed: median generationTokensPerSecond 110 is not atLeast 500/u);

  const wrongModel = await project(t);
  await wrongModel.setup();
  await wrongModel.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 200, 200, 200]));
  await wrongModel.add("c.json", receipt("2026-10-10T12:20:00Z", [900], MODEL), "tiny");
  const wrongReport = (await wrongModel.verify()).report;
  hasReason(wrongReport, /does not match the declared environment: model/u);
  hasReason(wrongReport, /Control tiny was not run/u);
});

test("undeclared exclusions and hash gaps make the verdict invalid", async (t) => {
  const p = await validProject(t);
  const evidencePath = join(p.dir, "evidence.json");
  const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
  const [first] = evidence.receipts;

  await writeFile(evidencePath, canonicalJson({ ...evidence, exclusions: [{ sha256: first.sha256, runIndex: 1, ruleId: "slow-run" }] }));
  hasReason((await p.verify()).report, /Undeclared exclusion: rule slow-run is not in the registration/u);
  await writeFile(evidencePath, canonicalJson({ ...evidence, exclusions: [{ sha256: first.sha256, runIndex: 2, ruleId: "warmup" }] }));
  hasReason((await p.verify()).report, /Undeclared exclusion: rule warmup does not cover run 2/u);
  await writeFile(evidencePath, canonicalJson({ ...evidence, exclusions: [{ sha256: first.sha256, runIndex: 0, ruleId: "warmup" }] }));
  assert.equal((await p.verify()).report.verdict, "supported");

  // Dropping an unfavourable receipt from the list leaves its frozen copy: a hash gap.
  await writeFile(evidencePath, canonicalJson({ receipts: evidence.receipts.slice(1) }));
  hasReason((await p.verify()).report, new RegExp(`Hash gap: receipts/${first.sha256}\\.json is not in the evidence list`, "u"));
  const { sha256: _hash, ...noHash } = first;
  await writeFile(evidencePath, canonicalJson({ receipts: [noHash, ...evidence.receipts.slice(1)] }));
  hasReason((await p.verify()).report, /Hash gap: Evidence entry 1 has no SHA-256/u);
  await writeFile(evidencePath, canonicalJson(evidence));
  assert.equal((await p.verify()).report.verdict, "supported");

  const receiptPath = join(p.dir, "receipts", `${first.sha256}.json`);
  const bytes = await readFile(receiptPath, "utf8");
  await p.writable(receiptPath, bytes.replace('"generationTokensPerSecond": 120', '"generationTokensPerSecond": 220'));
  hasReason((await p.verify()).report, new RegExp(`Receipt ${first.sha256} does not match its hash`, "u"));
  await unlink(receiptPath);
  const gone = await p.verify();
  assert.equal(gone.code, 3);
  hasReason(gone.report, new RegExp(`Receipt ${first.sha256} is unavailable`, "u"));
});

test("corrections keep the original number beside a successor link", async (t) => {
  const p = await validProject(t);
  const recorded = await p.run("verify", "qwen-decode", "--record");
  assert.equal(recorded.code, 0);
  const originalName = (await readdir(join(p.dir, "verdicts")))[0]!;
  const originalBytes = await readFile(join(p.dir, "verdicts", originalName), "utf8");
  assert.match((await p.run("correct", "qwen-decode", "--reason", "nothing changed")).err, /nothing to correct/u);

  p.setClock("2026-10-10T14:00:00.000Z");
  await p.add("c.json", receipt("2026-10-10T13:30:00Z", [1, 40, 41, 42, 43, 44]));
  assert.match((await p.run("verify", "qwen-decode", "--record")).err, /use `orvlet claim correct`/u);
  assert.equal((await p.run("correct", "qwen-decode")).code, 2);
  const corrected = await p.run("correct", "qwen-decode", "--reason", "A third receipt was measured.", "--json");
  assert.equal(corrected.code, 0, corrected.err);
  const record = JSON.parse(corrected.out);
  assert.equal(record.verdict, "refuted");
  assert.equal(record.previousValue, 126.5);
  assert.equal(record.previousVerdict, "supported");
  assert.equal(record.corrects, sha256(originalBytes));
  assert.equal(await readFile(join(p.dir, "verdicts", originalName), "utf8"), originalBytes);

  const shown = await p.run("show", "qwen-decode");
  assert.match(shown.out, new RegExp(`1\\. .* supported, generationTokensPerSecond 126\\.5, 4 samples, sha256 ${sha256(originalBytes)} \\[CORRECTED by ${record.sha256}\\]`, "u"));
  assert.match(shown.out, /Corrects [0-9a-f]{64}: originally supported with 126\.5\. Reason: A third receipt was measured\./u);
  assert.match(shown.out, /Replay now: Verdict: refuted/u);

  await p.writable(join(p.dir, "verdicts", originalName), originalBytes.replace("126.5", "226.5"));
  assert.match((await p.run("show", "qwen-decode")).out, /TAMPERED: bytes do not match the file name/u);
});

test("a receipt named by a recorded verdict cannot be dropped afterwards", async (t) => {
  // Independent verification found this (vresults/1542.md): dropping an unfavourable receipt from both
  // evidence.json and receipts/ after a verdict was recorded gave a plain inconclusive.
  const p = await validProject(t);
  assert.equal((await p.run("verify", "qwen-decode", "--record")).code, 0);
  const evidencePath = join(p.dir, "evidence.json");
  const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
  const [first] = evidence.receipts;
  await writeFile(evidencePath, canonicalJson({ receipts: evidence.receipts.slice(1) }));
  await unlink(join(p.dir, "receipts", `${first.sha256}.json`));
  const { code, report } = await p.verify();
  assert.deepEqual([code, report.verdict, report.value], [3, "invalid", null]);
  hasReason(report, new RegExp(`A receipt named by a recorded verdict is missing: ${first.sha256}`, "u"));
  const shown = await p.run("show", "qwen-decode");
  assert.match(shown.out, /Replay now: Verdict: invalid/u);
  assert.match(shown.out, /A receipt named by a recorded verdict is missing/u);

  // Deleting the receipt file alone, with the evidence entry kept, is reported too.
  const second = await validProject(t);
  assert.equal((await second.run("verify", "qwen-decode", "--record")).code, 0);
  const listed = JSON.parse(await readFile(join(second.dir, "evidence.json"), "utf8")).receipts[1].sha256;
  await unlink(join(second.dir, "receipts", `${listed}.json`));
  hasReason((await second.verify()).report, new RegExp(`A receipt named by a recorded verdict is missing: ${listed}`, "u"));

  // An unreadable file in verdicts/ also makes the replay invalid.
  const third = await validProject(t);
  await mkdir(join(third.dir, "verdicts"), { recursive: true });
  await writeFile(join(third.dir, "verdicts", "0001-junk.json"), "{}");
  hasReason((await third.verify()).report, /verdicts\/0001-junk\.json is not a verdict record/u);
});

test("a negative result without a control is an unproven instrument, not a refutation (row 2363)", async (t) => {
  const uncontrolled = await project(t);
  await uncontrolled.setup({ controls: [] });
  await uncontrolled.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 60, 70, 80]));
  const { code, report } = await uncontrolled.verify();
  assert.deepEqual([code, report.verdict], [3, "invalid"]);
  hasReason(report, /Unproven instrument/u);

  const controlled = await project(t);
  await controlled.setup();
  await controlled.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 60, 70, 80]));
  await controlled.add("c.json", receipt("2026-10-10T12:20:00Z", [900], CONTROL_MODEL), "tiny");
  assert.equal((await controlled.verify()).report.verdict, "refuted");

  const supported = await project(t);
  await supported.setup({ controls: [] });
  await supported.add("a.json", receipt("2026-10-10T12:30:00Z", [1, 130, 140, 150]));
  assert.equal((await supported.verify()).report.verdict, "supported");
});
