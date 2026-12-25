// Row 1522 real path (specs/qualitative-research-coding.md, "Verification"): the built `orvlet
// research` CLI against a real local vision model served by `llama-server` on a free 127.0.0.1
// port, in a disposable HOME. A counting proxy sits between the CLI and the server so every model
// request is counted independently of the CLI's own numbers.
//   node scripts/verify-research-coding-real-model.mjs --model <GGUF> --mmproj <GGUF> --receipt <dir> [--work <dir>]
// Phases (one process, in order): text corpus with held-out labels; Stop (SIGINT) during the run
// and resume from the journal; reproduction after a new process with zero requests; --rerun
// self-agreement; image corpus (vision) and the observations mode; weights and identity refusals;
// Work offline with the loopback provider (keeps working) and with a non-loopback provider (stops
// before connecting); reconcile twice with unchanged originals. The real ~/.orvlet is never read or
// written and nothing contacts a remote host.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { IMAGES, IMAGE_RUBRIC, LICENSE, TEXT_ITEMS, TEXT_LABELS, TEXT_RUBRIC, png } from "./research-coding-real-model-fixture.mjs";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    mmproj: { type: "string" },
    receipt: { type: "string" },
    work: { type: "string" },
    server: { type: "string", default: "llama-server" },
    "context-window": { type: "string", default: "8192" },
  },
});
if (!values.model || !values.mmproj || !values.receipt) {
  throw new Error("--model <GGUF>, --mmproj <GGUF> and --receipt <dir> are required");
}
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const receipt = resolve(values.receipt);
const work = values.work ? resolve(values.work) : await mkdtemp(join(tmpdir(), "orvlet-research-"));
const home = join(work, "home");
const lab = join(work, "lab");
const PROVIDER = "local";
const MODEL = "qwen3-vl-4b-instruct";
const MODEL_ID = `${PROVIDER}/${MODEL}`;
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  ORVLET_DATA_BASE_DIR: home,
  ORVLET_STORAGE_DIR: join(home, ".orvlet"),
  ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
  ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(home, ".orvlet", "v2", "provider_config.json"),
  // Never the user's desktop bridge or Keychain (a folder stands in for it).
  ORVLET_MCP_BRIDGE_FILE: join(home, "no-bridge", "bridge.json"),
  ORVLET_ENV: "test",
  ORVLET_TEST_KEYCHAIN_DIR: join(home, "test-keychain"),
  NO_COLOR: "1",
};

// ---------- process ownership: everything this script starts stops with it ----------
const owned = new Set();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.once(signal, () => {
    for (const child of owned) child.kill("SIGTERM");
    setTimeout(() => process.exit(143), 3000).unref();
  });
}

function freePort() {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });
}

async function startLlama() {
  const port = await freePort();
  if (port === 11434) throw new Error("refusing the Ollama port");
  const child = spawn(values.server, ["-m", values.model, "--mmproj", values.mmproj, "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", values["context-window"], "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"] });
  owned.add(child);
  child.once("exit", () => owned.delete(child));
  let log = "";
  child.stderr.on("data", (chunk) => (log = (log + chunk).slice(-20_000)));
  child.stdout.on("data", (chunk) => (log = (log + chunk).slice(-20_000)));
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(`llama-server exited: ${log.slice(-800)}`);
    if (Date.now() > deadline) throw new Error("llama-server did not become ready");
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
  return { port, child, props };
}

/** Loopback proxy in front of llama-server that counts chat-completion requests (the paid work). */
async function startCountingProxy(targetPort) {
  const port = await freePort();
  const counter = { chat: 0, other: 0, bodies: [] };
  const server = createHttpServer((incoming, outgoing) => {
    const isChat = incoming.method === "POST" && (incoming.url ?? "").endsWith("/chat/completions");
    if (isChat) counter.chat += 1;
    else counter.other += 1;
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      if (isChat) counter.bodies.push(body.toString("utf8"));
      const upstream = httpRequest(
        { host: "127.0.0.1", port: targetPort, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: `127.0.0.1:${targetPort}` } },
        (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        },
      );
      upstream.on("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      upstream.end(body);
    });
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  return { port, counter, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}

async function writeProvider(port, { contextWindow, baseUrl }) {
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  // A user-entered price for this local model (specs/model-cost-and-budgets.md) so the priced cost
  // path is exercised; it is not a vendor price.
  const price = { inputPerMillion: 0.1, outputPerMillion: 0.4 };
  await writeFile(env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: PROVIDER, templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "api-key" },
            api: { type: "openai-chat-completions", baseUrl: baseUrl ?? `http://127.0.0.1:${port}/v1` },
            personalModelIds: [MODEL],
          },
        }],
      },
      modelConfigRules: {
        providerModelRules: [{ providerId: PROVIDER, modelId: MODEL, config: { properties: { contextWindow, price, inputFormat: { supportsImage: true }, supportsJsonSchemaOutput: true } } }],
        manualProviderModelRules: [],
      },
      defaultModelSelection: { providerId: PROVIDER, modelId: MODEL },
    },
  }));
}

function cli(args, label, options = {}) {
  return new Promise((ok) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, "research", ...args, "--cwd", lab], { cwd: lab, env: { ...env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
    owned.add(child);
    child.once("exit", () => owned.delete(child));
    const timer = setTimeout(() => child.kill("SIGTERM"), (options.deadlineSeconds ?? 600) * 1000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    if (options.onSpawn) options.onSpawn(child);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      ok({ label, args, code, signal, wallMs: Date.now() - started, stdout, stderr: stderr.slice(-6000) });
    });
  });
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sha256File = (path) =>
  new Promise((ok, fail) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", fail).on("end", () => ok(hash.digest("hex")));
  });
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const log = [];
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) console.error(`CHECK FAILED: ${name}: ${JSON.stringify(detail)}`);
}

async function writeTextProject(name, extra = {}) {
  const labels = join(lab, `${name}-labels.jsonl`);
  await writeFile(labels, `${TEXT_LABELS.map(([item, code, value]) => JSON.stringify({ item, code, value, rater: "author" })).join("\n")}\n`);
  const project = { name, corpus: { license: LICENSE, items: TEXT_ITEMS }, rubric: TEXT_RUBRIC, model: { id: MODEL_ID, weightsFile: values.model }, labels: `${name}-labels.jsonl`, ...extra };
  const file = join(lab, `${name}.json`);
  await writeFile(file, JSON.stringify(project, null, 2));
  return file;
}

async function writeImageProject(name, images, extra = {}) {
  const items = [];
  const labelLines = [];
  for (const [file, spec] of Object.entries(IMAGES)) {
    await writeFile(join(lab, file), png(320, 200, spec.draw));
    items.push({ id: file.replace(".png", ""), image: file, observation: spec.observation });
    for (const [code, value] of Object.entries(spec.labels)) labelLines.push(JSON.stringify({ item: file.replace(".png", ""), code, value, rater: "author" }));
  }
  const labels = join(lab, `${name}-labels.jsonl`);
  await writeFile(labels, `${labelLines.join("\n")}\n`);
  const project = { name, corpus: { license: LICENSE, items }, rubric: IMAGE_RUBRIC, model: { id: MODEL_ID, weightsFile: values.model }, labels: `${name}-labels.jsonl`, images, ...extra };
  const file = join(lab, `${name}.json`);
  await writeFile(file, JSON.stringify(project, null, 2));
  return file;
}

const agreementOf = (report) => report.labels?.codes.map((code) => ({ code: code.code, labelled: code.labelled, compared: code.compared, agreed: code.agreed, agreement: code.agreement, kappa: code.kappa, confusion: code.confusion, uncompared: code.uncompared.length }));
const summaryOf = (result, report) => ({
  label: result.label, code: result.code, signal: result.signal, wallMs: result.wallMs,
  ...(report ? { summary: report.summary, run: report.run, cancelled: report.cancelled, stoppedBy: report.stoppedBy, reportSha256: report.reportSha256, labels: agreementOf(report), calibration: report.labels?.calibration, rerun: report.rerun ? { matched: report.rerun.matched, total: report.rerun.total } : undefined, failures: report.items.filter((item) => item.status === "failed").map((item) => ({ id: item.id, failure: item.failure })) } : {}),
  stderr: result.stderr.slice(-800),
});

await mkdir(receipt, { recursive: true });
await mkdir(lab, { recursive: true });
let llama;
let proxy;
try {
  llama = await startLlama();
  proxy = await startCountingProxy(llama.port);
  const contextWindow = llama.props.default_generation_settings?.n_ctx;
  await writeProvider(proxy.port, { contextWindow });
  const modelSha256 = await sha256File(values.model);
  log.push({ server: { model_path: llama.props.model_path, n_ctx: contextWindow, build: llama.props.build_info ?? null, port: llama.port, proxyPort: proxy.port, weightsSha256: modelSha256, mmproj: values.mmproj } });

  // 1. Text corpus with held-out labels.
  const textProject = await writeTextProject("notes");
  const textOut = join(receipt, "text-coding.json");
  let before = proxy.counter.chat;
  const text = await cli(["code", textProject, "--out", textOut], "text full run");
  const textReport = await readJson(textOut).catch(() => null);
  log.push(summaryOf(text, textReport));
  check("text run wrote a report", textReport !== null, { code: text.code, stderr: text.stderr.slice(-300) });
  check("text run sent one request per item through the proxy", proxy.counter.chat - before === TEXT_ITEMS.length, { proxied: proxy.counter.chat - before });
  check("text run requestsSent equals the proxy count", textReport?.run.requestsSent === proxy.counter.chat - before, { requestsSent: textReport?.run.requestsSent });
  check("the served weights are the declared file", textReport?.identity.model.servedWeightsFile === llama.props.model_path && textReport?.identity.model.weightsSha256 === modelSha256, textReport?.identity.model);
  check("labels never reached the model", !proxy.counter.bodies.slice(before).some((body) => body.includes('"rater"') || body.includes("author")), {});
  check("priced cost recorded", typeof textReport?.summary.costUsd === "number" && textReport.summary.costUsd > 0, { costUsd: textReport?.summary.costUsd });
  check("text run compared every label", textReport?.labels && textReport.labels.codes.every((code) => code.labelled === TEXT_ITEMS.length), agreementOf(textReport));

  // 2. Stop during the run, then resume: no request is repeated.
  const stopProject = await writeTextProject("notes-stop");
  const stopOut = join(receipt, "text-stop-resume.json");
  const stopJournal = `${stopOut}.journal.jsonl`;
  before = proxy.counter.chat;
  const stopped = await cli(["code", stopProject, "--out", stopOut], "text run stopped by SIGINT", {
    onSpawn: (child) => {
      // SIGINT once the second request is in flight (the first item's journal line exists and the
      // proxy has seen two chat requests).
      const poll = setInterval(async () => {
        try {
          const lines = (await readFile(stopJournal, "utf8")).trim().split("\n").filter(Boolean);
          if (lines.length >= 1 && proxy.counter.chat - before >= 2) {
            clearInterval(poll);
            child.kill("SIGINT");
          }
        } catch {}
      }, 50);
      child.once("close", () => clearInterval(poll));
    },
  });
  const stoppedReport = await readJson(stopOut).catch(() => null);
  const sentBeforeStop = proxy.counter.chat - before;
  const journaledBeforeStop = stoppedReport ? stoppedReport.items.filter((item) => item.status === "coded").length : 0;
  log.push({ ...summaryOf(stopped, stoppedReport), sentBeforeStop, journaledBeforeStop });
  check("stopped run exited 1 with cancelled: true", stopped.code === 1 && stoppedReport?.cancelled === true, { code: stopped.code, cancelled: stoppedReport?.cancelled });
  check("stopped run marks the remaining items cancelled", stoppedReport?.items.some((item) => item.failure?.reason === "cancelled"), {});
  before = proxy.counter.chat;
  const resumed = await cli(["code", stopProject, "--out", stopOut], "resume after Stop");
  const resumedReport = await readJson(stopOut).catch(() => null);
  const sentOnResume = proxy.counter.chat - before;
  log.push({ ...summaryOf(resumed, resumedReport), sentOnResume, totalSent: sentBeforeStop + sentOnResume });
  check("resume reused every journaled item", resumedReport?.run.resumed === journaledBeforeStop, { resumed: resumedReport?.run.resumed, journaledBeforeStop });
  check("resume sent only the remaining items", sentOnResume === TEXT_ITEMS.length - journaledBeforeStop, { sentOnResume, journaledBeforeStop });
  check("no paid request was repeated across Stop and resume", sentOnResume + journaledBeforeStop === TEXT_ITEMS.length && sentBeforeStop <= journaledBeforeStop + 1, { sentBeforeStop, sentOnResume, journaledBeforeStop });

  // 3. Reproduction after restart: a new process with the same --out sends nothing.
  before = proxy.counter.chat;
  const reproduced = await cli(["code", stopProject, "--out", stopOut], "reproduce after restart");
  const reproducedReport = await readJson(stopOut).catch(() => null);
  log.push({ ...summaryOf(reproduced, reproducedReport), sent: proxy.counter.chat - before });
  check("reproduction sent zero requests", proxy.counter.chat - before === 0, { sent: proxy.counter.chat - before });
  check("reproduction has the same reportSha256", reproducedReport?.reportSha256 === resumedReport?.reportSha256, { before: resumedReport?.reportSha256, after: reproducedReport?.reportSha256 });

  // 4. --rerun into another --out: the model's agreement with itself (requests are sent again).
  const rerunOut = join(receipt, "text-rerun.json");
  before = proxy.counter.chat;
  const rerun = await cli(["code", textProject, "--out", rerunOut, "--rerun", textOut], "rerun self-agreement");
  const rerunReport = await readJson(rerunOut).catch(() => null);
  log.push({ ...summaryOf(rerun, rerunReport), sent: proxy.counter.chat - before });
  check("rerun sent one request per item", proxy.counter.chat - before === TEXT_ITEMS.length, { sent: proxy.counter.chat - before });
  check("rerun reports matched/total", rerunReport?.rerun && rerunReport.rerun.total === TEXT_ITEMS.length, rerunReport?.rerun);

  // 5. Identity refusal: a changed rubric against the earlier report, nothing sent.
  const changed = JSON.parse(await readFile(textProject, "utf8"));
  changed.rubric.instructions += " Be generous.";
  const changedFile = join(lab, "notes-changed.json");
  await writeFile(changedFile, JSON.stringify(changed));
  before = proxy.counter.chat;
  const refused = await cli(["code", changedFile, "--out", join(receipt, "never-written.json"), "--rerun", textOut], "rerun identity refusal");
  log.push(summaryOf(refused));
  check("identity refusal exits 2 without a request", refused.code === 2 && proxy.counter.chat - before === 0 && /not the same/u.test(refused.stderr), { code: refused.code, sent: proxy.counter.chat - before });

  // 6. Image corpus: vision, then the observations mode (the image is never sent).
  const imageProject = await writeImageProject("shapes", "vision");
  const imageOut = join(receipt, "image-coding.json");
  before = proxy.counter.chat;
  const image = await cli(["code", imageProject, "--out", imageOut], "image run (vision)");
  const imageReport = await readJson(imageOut).catch(() => null);
  log.push(summaryOf(image, imageReport));
  check("image run sent one request per image", proxy.counter.chat - before === Object.keys(IMAGES).length, { sent: proxy.counter.chat - before });
  check("image requests carried image input", proxy.counter.bodies.slice(before).every((body) => body.includes("image_url") || body.includes("data:image/png")), {});
  check("image items were coded from the image", imageReport?.items.every((item) => item.modality === "image" && item.codedFrom === undefined), {});
  check("image run compared every label", imageReport?.labels && imageReport.labels.codes.every((code) => code.labelled === Object.keys(IMAGES).length), agreementOf(imageReport));
  const observationProject = await writeImageProject("shapes-observed", "observations");
  const observationOut = join(receipt, "observation-coding.json");
  before = proxy.counter.chat;
  const observed = await cli(["code", observationProject, "--out", observationOut], "image run (observations)");
  const observedReport = await readJson(observationOut).catch(() => null);
  log.push(summaryOf(observed, observedReport));
  check("observation requests never carried image bytes", !proxy.counter.bodies.slice(before).some((body) => body.includes("data:image")), {});
  check("observation items say codedFrom: observation", observedReport?.items.every((item) => item.modality === "observation" && (item.status === "failed" || item.codedFrom === "observation")), {});

  // 7. Weights refusals: a wrong declared hash and a file the server does not serve.
  const badHash = await writeTextProject("notes-badhash", { model: { id: MODEL_ID, weightsFile: values.model, weightsSha256: "0".repeat(64) } });
  const wrongFile = await writeTextProject("notes-wrongfile", { model: { id: MODEL_ID, weightsFile: values.mmproj } });
  before = proxy.counter.chat;
  const badHashResult = await cli(["code", badHash, "--out", join(receipt, "never-written.json")], "declared hash wrong");
  const wrongFileResult = await cli(["code", wrongFile, "--out", join(receipt, "never-written.json")], "served weights are another file");
  log.push(summaryOf(badHashResult), summaryOf(wrongFileResult));
  check("wrong declared hash is refused (exit 2) without a request", badHashResult.code === 2 && /SHA-256/u.test(badHashResult.stderr), { code: badHashResult.code, stderr: badHashResult.stderr.slice(-300) });
  check("weights the server does not serve are refused (exit 2)", wrongFileResult.code === 2 && /serves/u.test(wrongFileResult.stderr), { code: wrongFileResult.code, stderr: wrongFileResult.stderr.slice(-300) });
  check("weights refusals sent nothing", proxy.counter.chat - before === 0, { sent: proxy.counter.chat - before });

  // 8. Work offline (the desktop settings switch, specs/offline-mode.md): the loopback provider
  //    keeps working; a keyless local-network provider on an ordinary port stops the run before any
  //    connection and the audit file records the refusal.
  const settingsFile = join(home, ".orvlet", "v2", "setting.json");
  await writeFile(settingsFile, JSON.stringify({ offlineMode: true, networkAuditLog: true }));
  const offlineEnv = { ORVLET_DESKTOP_HOME_DIR: home };
  const offlineProject = await writeTextProject("notes-offline");
  const offlineOut = join(receipt, "text-offline-loopback.json");
  before = proxy.counter.chat;
  const offlineLocal = await cli(["code", offlineProject, "--out", offlineOut], "Work offline with the loopback provider", { env: offlineEnv });
  const offlineLocalReport = await readJson(offlineOut).catch(() => null);
  log.push({ ...summaryOf(offlineLocal, offlineLocalReport), sent: proxy.counter.chat - before });
  check("Work offline keeps the provider on this Mac working", proxy.counter.chat - before === TEXT_ITEMS.length && offlineLocalReport?.stoppedBy === null, { sent: proxy.counter.chat - before, stoppedBy: offlineLocalReport?.stoppedBy });
  await writeProvider(proxy.port, { contextWindow, baseUrl: "http://10.255.255.1:8080/v1" });
  const remoteProject = await writeTextProject("notes-remote", { model: { id: MODEL_ID } });
  const remoteOut = join(receipt, "text-offline-remote.json");
  before = proxy.counter.chat;
  const offlineRemote = await cli(["code", remoteProject, "--out", remoteOut], "Work offline with a non-loopback provider", { env: offlineEnv, deadlineSeconds: 120 });
  const offlineRemoteReport = await readJson(remoteOut).catch(() => null);
  await new Promise((ok) => setTimeout(ok, 300));
  const audit = (await readFile(join(home, ".orvlet", "v2", "network-audit.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  log.push({ ...summaryOf(offlineRemote, offlineRemoteReport), sent: proxy.counter.chat - before, audit });
  check("Work offline stops at the first item for a non-loopback provider", offlineRemote.code === 1 && offlineRemoteReport?.stoppedBy === "offline" && offlineRemoteReport.items[0].failure?.reason === "offline" && offlineRemoteReport.items.slice(1).every((item) => item.failure?.reason === "cancelled"), { code: offlineRemote.code, stoppedBy: offlineRemoteReport?.stoppedBy });
  check("the audit file records only blocked connections outside this Mac", audit.length > 0 && audit.every((entry) => entry.decision === "blocked" && entry.host === "10.255.255.1"), { audit });
  await writeFile(join(receipt, "network-audit.jsonl"), `${audit.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  await rm(settingsFile, { force: true });
  await writeProvider(proxy.port, { contextWindow });

  // 9. Reconcile twice: proposals only, originals unchanged, review hash reproduced.
  const customers = join(lab, "customers.csv");
  const orders = join(lab, "orders.jsonl");
  await writeFile(customers, 'id,name,mail,joined\n1,"Ann Lee",ann@example.com,2024-01-02\n2,ann lee,ANN@example.com,2024-01-02\n3,Jon Smyth,jon@example.com,2024-03-04\n4,Jon Smith,jon.s@example.com,2024-03-05\n5,"Lee, Ann",ann@example.com,2024-01-02\n');
  await writeFile(orders, '{"order":"a","customer":"1","total":30,"Joined":"2024"}\n{"order":"b","customer":" 1","total":31,"Joined":"2024"}\n{"order":"c","customer":"9","total":50,"Joined":"x"}\n{"order":"d","customer":"3","total":"12.5","Joined":"2024"}\n');
  const originals = { customers: sha256(await readFile(customers)), orders: sha256(await readFile(orders)) };
  const reconcileFile = join(lab, "reconcile.json");
  await writeFile(reconcileFile, JSON.stringify({
    name: "sales",
    datasets: [{ id: "customers", file: "customers.csv" }, { id: "orders", file: "orders.jsonl" }],
    dedupe: [
      { dataset: "customers", keys: ["name", "mail"], normalize: ["trim", "lowercase", "collapseWhitespace"] },
      { dataset: "customers", keys: ["mail"], near: { column: "name", minSimilarity: 0.6 } },
    ],
    joins: [{ id: "who", left: { dataset: "orders", column: "customer" }, right: { dataset: "customers", column: "id" }, normalize: ["trim"] }],
  }, null, 2));
  const reviewOut = join(receipt, "reconcile-review.json");
  const reconcile1 = await cli(["reconcile", reconcileFile, "--out", reviewOut], "reconcile first run");
  const review1 = await readJson(reviewOut).catch(() => null);
  const reconcile2 = await cli(["reconcile", reconcileFile, "--out", reviewOut], "reconcile second run");
  const review2 = await readJson(reviewOut).catch(() => null);
  log.push({ label: "reconcile", codes: [reconcile1.code, reconcile2.code], reviewSha256: [review1?.reviewSha256, review2?.reviewSha256], originalsUnchanged: review1?.originalsUnchanged, groups: review1?.dedupe.map((rule) => rule.groups.map((group) => ({ kind: group.kind, rows: group.rows, review: group.review }))), join: review1 ? { matched: review1.joins[0].matched, ambiguous: review1.joins[0].ambiguous, unmatchedLeft: review1.joins[0].unmatchedLeft, unmatchedRight: review1.joins[0].unmatchedRight, mapped: review1.joins[0].columns.mapped } : null });
  check("reconcile exits 0 twice with the same reviewSha256", reconcile1.code === 0 && reconcile2.code === 0 && review1?.reviewSha256 === review2?.reviewSha256, { codes: [reconcile1.code, reconcile2.code] });
  check("reconcile proposes normalized and near duplicate groups for review", review1?.dedupe[0].groups.some((group) => group.kind === "normalized" && group.review) && review1?.dedupe[1].groups.some((group) => group.kind === "near" && group.review), {});
  check("reconcile reports ambiguous and unmatched join rows and a mismatched column", review1?.joins[0].ambiguous.length > 0 && review1.joins[0].unmatchedLeft.length > 0 && review1.joins[0].unmatchedRight.length > 0 && review1.joins[0].columns.mapped.some((entry) => entry.left === "Joined" && entry.right === "joined" && entry.typeMismatch), {});
  check("reconcile left the originals unchanged", review1?.originalsUnchanged === true && sha256(await readFile(customers)) === originals.customers && sha256(await readFile(orders)) === originals.orders, {});

  // Copy the fixtures that the receipt describes.
  await writeFile(join(receipt, "text-project.json"), `${JSON.stringify(JSON.parse(await readFile(textProject, "utf8")), null, 2)}\n`);
  await writeFile(join(receipt, "text-labels.jsonl"), await readFile(join(lab, "notes-labels.jsonl")));
  await writeFile(join(receipt, "image-project.json"), `${JSON.stringify(JSON.parse(await readFile(imageProject, "utf8")), null, 2)}\n`);
  await writeFile(join(receipt, "image-labels.jsonl"), await readFile(join(lab, "shapes-labels.jsonl")));
  await writeFile(join(receipt, "reconcile.json"), await readFile(reconcileFile));
  await writeFile(join(receipt, "customers.csv"), await readFile(customers));
  await writeFile(join(receipt, "orders.jsonl"), await readFile(orders));
} finally {
  if (proxy) await proxy.close();
  if (llama && llama.child.exitCode === null) {
    llama.child.kill("SIGTERM");
    await new Promise((ok) => llama.child.once("exit", ok));
  }
}

const scrub = (text) => text.replaceAll(work, "<work>").replaceAll(receipt, "<receipt>");
const result = { scope: "Real local GGUF vision model via llama-server on 127.0.0.1 behind a counting loopback proxy, built orvlet CLI, disposable HOME.", model: values.model, mmproj: values.mmproj, proxyRequests: proxy ? { chat: proxy.counter.chat, other: proxy.counter.other } : null, checks, log };
await writeFile(join(receipt, "real-model-run.json"), `${scrub(JSON.stringify(result, null, 2))}\n`);
if (!values.work) await rm(work, { recursive: true, force: true });
const failed = checks.filter((entry) => !entry.ok);
console.log(JSON.stringify({ checks: checks.length, failed: failed.map((entry) => entry.name), proxyChatRequests: proxy?.counter.chat }, null, 2));
process.exit(failed.length === 0 ? 0 : 1);
