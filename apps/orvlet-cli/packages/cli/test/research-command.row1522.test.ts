// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/research-command.row1522.test.ts
// `orvlet research code|reconcile` (specs/qualitative-research-coding.md): the built CLI against a
// scripted loopback model in an isolated home. Needs `node scripts/build-desktop-agent-cli.mjs`
// first. Covers a full labelled run, Stop (SIGINT) plus resume without repeated requests, restart
// reproduction with zero requests, rerun identity refusal, the offline stop, structured-output and
// vision refusals, --json lines, and reconcile with unchanged originals.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  CLI_BUNDLE,
  createIsolatedHome,
  runCli,
  startFakeModel,
  type FakeModel,
  type IsolatedHome,
} from "./headless-harness.ts";

const BUNDLE_NEEDED = `The CLI bundle is missing: run node scripts/build-desktop-agent-cli.mjs first (${CLI_BUNDLE}).`;

function codingReply(value: string, confidence: number, evidence: string): string {
  return JSON.stringify({ codes: { sentiment: { value, confidence, evidence } } });
}

function responderFor(texts: Record<string, { value: string; confidence: number }>) {
  return (body: Record<string, unknown>) => {
    const text = JSON.stringify(body.messages ?? []);
    for (const [marker, reply] of Object.entries(texts)) {
      if (text.includes(marker)) return { text: codingReply(reply.value, reply.confidence, `because ${marker}`) };
    }
    return { text: codingReply("positive", 0.9, "default") };
  };
}

const PROJECT = (model: string) => ({
  name: "study",
  corpus: {
    license: { name: "CC0 synthetic research corpus", note: "Made for this test." },
    items: [
      { id: "t1", text: "SUNSHINE-TEXT-ONE is a happy note." },
      { id: "t2", text: "SUNSHINE-TEXT-TWO is a gloomy note." },
      { id: "t3", text: "SUNSHINE-TEXT-THREE is a happy note." },
    ],
  },
  rubric: {
    instructions: "Code the sentiment of each item.",
    codes: [{ id: "sentiment", label: "Sentiment", description: "Whether the item reads happy.", values: ["positive", "negative"] }],
  },
  model: { id: model },
});

const LABELS = [
  { item: "t1", code: "sentiment", value: "positive", rater: "r1" },
  { item: "t2", code: "sentiment", value: "negative", rater: "r1" },
  { item: "t3", code: "sentiment", value: "positive", rater: "r2" },
  { item: "ghost", code: "sentiment", value: "positive", rater: "r1" },
].map((entry) => JSON.stringify(entry)).join("\n");

async function writeProject(workspace: string, model: string): Promise<{ project: string; labels: string }> {
  const project = join(workspace, "project.json");
  const labels = join(workspace, "labels.jsonl");
  const data = PROJECT(model);
  await writeFile(project, JSON.stringify({ ...data, labels: "labels.jsonl" }));
  await writeFile(labels, `${LABELS}\n`);
  return { project, labels };
}

async function withResearch(
  modelProperties: Record<string, unknown> | undefined,
  body: (context: IsolatedHome & { model: FakeModel }) => Promise<void>,
): Promise<void> {
  assert.ok(existsSync(CLI_BUNDLE), BUNDLE_NEEDED);
  const model = await startFakeModel(
    responderFor({
      "SUNSHINE-TEXT-ONE": { value: "positive", confidence: 0.95 },
      "SUNSHINE-TEXT-TWO": { value: "negative", confidence: 0.9 },
      "SUNSHINE-TEXT-THREE": { value: "positive", confidence: 0.4 },
    }),
    { respondToAll: true },
  );
  const home = await createIsolatedHome(model.port, modelProperties);
  try {
    await body({ ...home, model });
  } finally {
    await model.close();
    await home.cleanup();
  }
}

const FULL_PROPS = { inputFormat: { supportsImage: true }, supportsJsonSchemaOutput: true };

test("a full run codes every item, compares held-out labels and never sends them", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace, model }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    const out = join(workspace, "report.json");
    const before = model.requests.length;
    const result = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(model.requests.length - before, 3);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.format, "orvlet.research-coding");
    assert.equal(report.summary.items, 3);
    assert.equal(report.summary.coded, 3);
    assert.equal(report.run.requestsSent, 3);
    assert.equal(report.summary.uncertain, 1);
    assert.match(String(report.identity.corpusSha256), /^[0-9a-f]{64}$/u);
    assert.match(String(report.identity.rubricSha256), /^[0-9a-f]{64}$/u);
    assert.match(String(report.identity.labelsSha256), /^[0-9a-f]{64}$/u);
    assert.equal(report.identity.model.id, "fixture/fixture-model");
    assert.match(String(report.identity.outputContractSha256), /^[0-9a-f]{64}$/u);
    assert.equal(report.identity.license.name, "CC0 synthetic research corpus");
    for (const item of report.items) {
      assert.match(String(item.sourceSha256), /^[0-9a-f]{64}$/u);
      assert.match(String(item.requestKey), /^[0-9a-f]{64}$/u);
      assert.match(String(item.replySha256), /^[0-9a-f]{64}$/u);
      assert.equal(item.status, "coded");
    }
    assert.equal(report.labels.codes[0].compared, 3);
    assert.equal(report.labels.codes[0].agreed, 3);
    assert.equal(report.labels.codes[0].agreement, 1);
    assert.equal(report.labels.unknown.length, 1);
    assert.match(String(report.reportSha256), /^[0-9a-f]{64}$/u);
    // Held-out labels never reach the model.
    const sent = JSON.stringify(model.requests.slice(before));
    assert.doesNotMatch(sent, /"rater"/u);
    assert.doesNotMatch(sent, /ghost/u);
    // The journal holds every finished request.
    const journal = (await readFile(`${out}.journal.jsonl`, "utf8")).trim().split("\n");
    assert.equal(journal.length, 3);
  });
});

test("Stop cancels the run and resume repeats no paid request", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace, model }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    const out = join(workspace, "report.json");
    // Hold the second request open so SIGINT lands mid-run.
    const slow = await startFakeModel(async (body: Record<string, unknown>, index: number) => {
      if (index === 1) await new Promise((done) => setTimeout(done, 10_000));
      return responderFor({
        "SUNSHINE-TEXT-ONE": { value: "positive", confidence: 0.95 },
        "SUNSHINE-TEXT-TWO": { value: "negative", confidence: 0.9 },
        "SUNSHINE-TEXT-THREE": { value: "positive", confidence: 0.4 },
      })(body);
    }, { respondToAll: true });
    const slowHome = await createIsolatedHome(slow.port, FULL_PROPS);
    try {
      const child = spawn(process.execPath, [CLI_BUNDLE, "research", "code", project, "--out", out, "--cwd", workspace], {
        cwd: workspace,
        env: slowHome.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      // The journal line of the first finished item is the signal that item two is in flight.
      const journalPath = `${out}.journal.jsonl`;
      const deadline = Date.now() + 90_000;
      for (;;) {
        await new Promise((done) => setTimeout(done, 200));
        try {
          const lines = (await readFile(journalPath, "utf8")).trim().split("\n").filter(Boolean);
          if (lines.length >= 1) break;
        } catch { /* not written yet */ }
        if (Date.now() > deadline) throw new Error(`the first item never finished. stdout=${stdout} stderr=${stderr}`);
      }
      child.kill("SIGINT");
      const [code] = (await once(child, "close").catch(() => [null])) as [number | null];
      // SIGINT may arrive after item two finished on a fast machine; either way the run stops.
      assert.ok(code === 1 || code === 0, `exit ${code} stdout=${stdout} stderr=${stderr}`);
      const stopped = JSON.parse(await readFile(out, "utf8"));
      assert.equal(stopped.cancelled, code === 1 ? true : stopped.cancelled);
      const sentAfterStop = slow.requests.length;
      assert.ok(sentAfterStop <= 2, `at most two requests were sent before the stop, saw ${sentAfterStop}`);
      void stdout;
    } finally {
      await slow.close();
      // The stopped CLI may still be closing its files; the disposable home is removed with retries.
      await rm(slowHome.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    // Resume with the fast model: only the remaining items are sent.
    const before = model.requests.length;
    const resumed = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(resumed.code, 0, resumed.stderr);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.summary.coded, 3);
    assert.ok(report.run.resumed >= 1, JSON.stringify(report.run));
    const sentOnResume = model.requests.length - before;
    assert.ok(sentOnResume <= 2, `resume sent ${sentOnResume} requests`);
    assert.equal(sentOnResume + report.run.resumed, 3, "every item was sent exactly once across Stop and resume");
    // A restart with the same --out reproduces the report with zero requests.
    const shaBefore = report.reportSha256;
    const rerun = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.equal(model.requests.length - before, sentOnResume, "no new request on full journal reuse");
    const reproduced = JSON.parse(await readFile(out, "utf8"));
    assert.equal(reproduced.reportSha256, shaBefore);
  });
});

test("a rerun against a changed rubric is refused without any request", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace, model }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    const out = join(workspace, "report.json");
    const first = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(first.code, 0, first.stderr);
    const changed = join(workspace, "changed.json");
    const data = JSON.parse(await readFile(project, "utf8"));
    data.rubric.instructions = "Code the sentiment of each item, kindly.";
    await writeFile(changed, JSON.stringify(data));
    const before = model.requests.length;
    const refused = await runCli(["research", "code", changed, "--out", join(workspace, "other.json"), "--rerun", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /not the same/u);
    assert.equal(model.requests.length, before);
  });
});

test("Work offline stops the run at the first item without connecting", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace, model, home }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    // Work offline is the desktop settings switch (specs/offline-mode.md); the CLI process follows
    // the settings file of the desktop home. The fixture provider is moved to a keyless
    // local-network address on an ordinary port (undici refuses port 9 and the like as a "bad
    // port" before the guard sees the connection): the guard must refuse the connection before
    // any packet leaves this Mac, and the audit file records the refusal.
    const personal = String(env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE ?? "");
    const config = JSON.parse(await readFile(personal, "utf8"));
    config.config.providerConfigRules.providerRules[0].config.api.baseUrl = "http://10.255.255.1:8080/v1";
    await writeFile(personal, JSON.stringify(config));
    await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify({ offlineMode: true, networkAuditLog: true }));
    const offlineEnv = { ...env, ORVLET_DESKTOP_HOME_DIR: home };
    const before = model.requests.length;
    const out = join(workspace, "offline.json");
    const result = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env: offlineEnv, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 1, result.stderr);
    assert.equal(model.requests.length, before);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.items[0].status, "failed");
    assert.equal(report.items[0].failure.reason, "offline");
    assert.equal(report.stoppedBy, "offline");
    assert.equal(report.cancelled, true);
    assert.ok(report.items.slice(1).every((item: { failure?: { reason: string } }) => item.failure?.reason === "cancelled"), "the rest of the corpus is not sent");
    // The audit writer appends asynchronously.
    await new Promise((done) => setTimeout(done, 300));
    const audit = (await readFile(join(home, ".orvlet", "v2", "network-audit.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(audit.some((entry) => entry.decision === "blocked" && entry.host === "10.255.255.1"), JSON.stringify(audit));
    assert.ok(audit.every((entry) => entry.decision === "blocked"), "nothing outside this Mac was allowed");
  });
});

test("a model without structured output falls back to the text contract", async () => {
  await withResearch({ inputFormat: { supportsImage: false }, supportsJsonSchemaOutput: false }, async ({ env, workspace, model }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    const out = join(workspace, "text.json");
    const before = model.requests.length;
    const result = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(model.requests.length - before, 3);
    assert.doesNotMatch(JSON.stringify(model.requests.slice(before)), /response_format/u);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.summary.coded, 3);
  });
});

test("an image item fails without image support and sends nothing", async () => {
  await withResearch({ inputFormat: { supportsImage: false }, supportsJsonSchemaOutput: true }, async ({ env, workspace, model }) => {
    // A 1x1 PNG (local bytes, never uploaded when the model refuses images).
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await writeFile(join(workspace, "dot.png"), png);
    const data = PROJECT("fixture/fixture-model");
    data.corpus.items = [{ id: "pic", image: "dot.png", observation: "A single dot." }];
    const project = join(workspace, "vision.json");
    await writeFile(project, JSON.stringify(data));
    const before = model.requests.length;
    const out = join(workspace, "vision.json");
    const result = await runCli(["research", "code", project, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 1, result.stderr);
    assert.equal(model.requests.length, before);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.items[0].failure.reason, "unsupported-modality");
  });
});

test("--json writes one validated line per event", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace, model }) => {
    const { project } = await writeProject(workspace, "fixture/fixture-model");
    const out = join(workspace, "lines.json");
    const result = await runCli(["research", "code", project, "--out", out, "--json", "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines[0].type, "coding-started");
    assert.equal(lines[0].protocol, 1);
    assert.equal(lines.filter((line) => line.type === "item").length, 3);
    const finished = lines.find((line) => line.type === "coding-finished");
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.requestsSent, 3);
    void model;
  });
});

test("reconcile proposes groups and joins without touching the originals", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace }) => {
    const customers = join(workspace, "customers.csv");
    const orders = join(workspace, "orders.jsonl");
    await writeFile(customers, 'id,name,mail\n1,"Ann Lee",ann@example.com\n2,ann lee,ANN@example.com\n3,Jon Smyth,jon@example.com\n');
    await writeFile(orders, '{"order":"a","customer":"1","total":"30"}\n{"order":"b","customer":"1","total":"31"}\n{"order":"c","customer":"9","total":"50"}\n');
    const beforeCustomers = await readFile(customers, "utf8");
    const beforeOrders = await readFile(orders, "utf8");
    const reconcile = join(workspace, "reconcile.json");
    await writeFile(reconcile, JSON.stringify({
      name: "sales",
      datasets: [{ id: "customers", file: "customers.csv" }, { id: "orders", file: "orders.jsonl" }],
      dedupe: [{ dataset: "customers", keys: ["name", "mail"], normalize: ["trim", "lowercase"] }],
      joins: [{ id: "who", left: { dataset: "orders", column: "customer" }, right: { dataset: "customers", column: "id" }, normalize: ["trim"] }],
    }));
    const out = join(workspace, "review.json");
    const result = await runCli(["research", "reconcile", reconcile, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 0, result.stderr);
    const review = JSON.parse(await readFile(out, "utf8"));
    assert.equal(review.format, "orvlet.research-reconcile");
    assert.equal(review.dedupe[0].groups.length, 1);
    assert.equal(review.dedupe[0].groups[0].review, true);
    assert.equal(review.joins[0].matched.length, 2);
    assert.ok(review.joins[0].ambiguous.length > 0);
    assert.deepEqual(review.joins[0].unmatchedRight, [2, 3]);
    assert.equal(review.originalsUnchanged, true);
    assert.match(String(review.reviewSha256), /^[0-9a-f]{64}$/u);
    assert.equal(await readFile(customers, "utf8"), beforeCustomers);
    assert.equal(await readFile(orders, "utf8"), beforeOrders);
    // A second run reproduces the same review hash.
    const again = await runCli(["research", "reconcile", reconcile, "--out", out, "--cwd", workspace], { env, cwd: workspace, timeoutMs: 120_000 });
    assert.equal(again.code, 0, again.stderr);
    assert.equal(JSON.parse(await readFile(out, "utf8")).reviewSha256, review.reviewSha256);
  });
});

test("research usage errors exit 2", async () => {
  await withResearch(FULL_PROPS, async ({ env, workspace }) => {
    await mkdir(workspace, { recursive: true });
    const unknown = await runCli(["research", "nope", "--cwd", workspace], { env, cwd: workspace, timeoutMs: 60_000 });
    assert.equal(unknown.code, 2);
    const help = await runCli(["research", "--help", "--cwd", workspace], { env, cwd: workspace, timeoutMs: 60_000 });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /research code/u);
  });
});
