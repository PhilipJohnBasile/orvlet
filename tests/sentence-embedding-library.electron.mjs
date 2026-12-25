// Real packaged Library selection, owner API and exact checkpoints; isolated profile only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./fixtures/desktop-acceptance-helpers.mjs";
import { collectTextTaskTraces } from "./fixtures/bert-task-acceptance-helpers.mjs";

const output = resolve(process.env.ORVLET_SENTENCE_OUTPUT ?? "");
const executable = process.env.ORVLET_PACKAGED_EXECUTABLE;
const referencePath = process.env.ORVLET_SENTENCE_REFERENCE;
const embeddingProfile = process.env.ORVLET_SENTENCE_EMBEDDING_PROFILE ?? "orvlet";
const defaultReferencePath = process.env.ORVLET_SENTENCE_DEFAULT_REFERENCE;
assert.ok(process.env.ORVLET_SENTENCE_OUTPUT && executable && referencePath, "Supply explicit output, executable and reference");
assert.ok(["orvlet", "checkpoint"].includes(embeddingProfile), "Select a supported embedding profile");
assert.ok(embeddingProfile !== "checkpoint" || defaultReferencePath, "Checkpoint acceptance also requires the unchanged default-policy reference");
assert.equal(await stat(join(output, "run.json")).catch(() => null), null, "Retain previous receipts");
await mkdir(join(output, "traces"), { recursive: true });
const reference = JSON.parse(await readFile(referencePath, "utf8"));
const defaultReference = defaultReferencePath ? JSON.parse(await readFile(defaultReferencePath, "utf8")) : reference;
if (embeddingProfile === "checkpoint") {
  assert.deepEqual(reference.models.map(({ rank, repository, revision }) => ({ rank, repository, revision })),
    defaultReference.models.map(({ rank, repository, revision }) => ({ rank, repository, revision })),
    "Both profiles must use the same original checkpoints in the same order");
}
const run = promisify(execFile);
async function hash(path) {
  const digest = createHash("sha256");
  for await (const part of createReadStream(path)) digest.update(part);
  return digest.digest("hex");
}
const bundle = dirname(dirname(dirname(executable)));
const report = {
  passed: false, sourceCommit: process.env.ORVLET_SOURCE_COMMIT, executable,
  executableSHA256: await hash(executable),
  nativeHelperSHA256: await hash(join(bundle, "Contents/Resources/orvlet-engine/orvlet-engine")),
  referenceSHA256: await hash(referencePath), fixtureSHA256: await hash(new URL(import.meta.url)),
  embeddingProfile, defaultReferenceSHA256: await hash(defaultReferencePath ?? referencePath),
  hardware: { cpu: (await run("sysctl", ["-n", "machdep.cpu.brand_string"])).stdout.trim(),
    memoryBytes: Number((await run("sysctl", ["-n", "hw.memsize"])).stdout),
    os: (await run("sw_vers", ["-productVersion"])).stdout.trim(), arch: process.arch },
  models: [], pageErrors: [], limitations: [
    "Background acceptance does not qualify the native folder picker or normal focus.",
    "API numerical execution uses this application's owned engine after actual Library selection.",
    "Chromium software rendering is distinct from native MLX Metal inference.",
    "Metal capture files require operation review; process RSS sampling is not an exact GPU allocation peak.",
  ],
};
for (const model of reference.models)
  for (const [name, expected] of Object.entries(model.artifactHashes))
    assert.equal(await hash(join(model.checkpoint, name)), expected, `Original checkpoint changed: ${name}`);
if (embeddingProfile === "checkpoint")
  for (const [index, model] of reference.models.entries())
    assert.deepEqual(model.artifactHashes, defaultReference.models[index].artifactHashes, "Profile references must bind the same artifacts");
const assetRoots = [...new Set(reference.models.map((model) => dirname(dirname(model.checkpoint))))];
const fixture = await createAcpHome(9);
Object.assign(fixture.env, { ORVLET_DATA_BASE_DIR: fixture.home, USERPROFILE: fixture.home });
const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
await writeFile(settingsPath, JSON.stringify({
  chromiumHardwareAcceleration: false, computerUseEnabled: false,
  settingsSyncFirstRunPromptHandled: true, companionPetEnabled: false, offlineMode: true,
  orvletModelLibraryFolders: assetRoots.map((path, index) => ({ id: `sentence-acceptance-${index}`, path })),
  orvletEngineGpuCapture: true, orvletEngineGpuCaptureDirectory: join(output, "traces"),
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
report.profile = fixture.home;
let desktop, watchdog, sampler, peakRssKiB = 0;
async function retain() {
  await writeFile(join(output, "run.json"), JSON.stringify({ ...report, sampledPeakProcessRssKiB: peakRssKiB }, null, 2) + "\n");
}
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet sentence encoder acceptance", {
    backgroundAcceptance: true, chromiumSoftwareRenderer: true,
    packagedExecutable: { path: executable, sha256: report.executableSHA256 },
    onApp: (app) => {
      desktop = { app };
      watchdog = setTimeout(() => app.process().kill("SIGKILL"), 240_000);
      void waitFor(async () => {
        for (const page of app.windows()) {
          const welcome = page.getByRole("button", { name: "Start Orvlet", exact: true });
          if (await welcome.isVisible().catch(() => false)) { await welcome.click(); return true; }
          if (await page.getByTestId("v4-composer-input").count().catch(() => 0)) return true;
        }
        return false;
      }, "welcome or composer", 25_000).catch(() => {});
    },
  });
  desktop.page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await desktop.page.getByTestId("task-settings-button").click();
  await library();
  clearInterval(sampler);
  const pid = await waitFor(async () => {
    const value = await run("pgrep", ["-P", String(desktop.app.process().pid), "-f", "/orvlet-engine"]).catch(() => null);
    return value?.stdout.trim() ? Number(value.stdout.trim()) : false;
  }, "application-owned engine");
  report.helperPids = [...(report.helperPids ?? []), pid];
  sampler = setInterval(() => void run("ps", ["-o", "rss=", "-p", String(pid)])
    .then(({ stdout }) => { peakRssKiB = Math.max(peakRssKiB, Number(stdout.trim()) || 0); })
    .catch(() => {}), 50);
}
async function library() {
  await desktop.page.getByTestId("settings-section-nav-modelLibrary").click();
  await desktop.page.getByTestId("model-library-tab-library").click();
}
async function select(model) {
  await library();
  const row = desktop.page.getByTestId("model-library-row").filter({ has: desktop.page.locator(`[title$="/${model.revision}"]`) });
  await row.waitFor({ timeout: 90_000 });
  const choice = row.getByTestId("model-library-use-for-embeddings");
  assert.equal(await choice.isEnabled(), true);
  if ((await choice.getAttribute("aria-pressed")) !== "true") await choice.click();
  await waitFor(async () => (await choice.getAttribute("aria-pressed")) === "true", "saved encoder selection");
  const identity = await row.getAttribute("data-model-id");
  assert.ok(identity.endsWith(`/${model.revision}`));
  return identity;
}
async function api() {
  await desktop.page.getByTestId("settings-section-nav-engineApi").click();
  const endpoint = desktop.page.getByLabel("Engine API endpoint", { exact: true });
  await endpoint.waitFor({ timeout: 30_000 });
  const origin = await endpoint.textContent();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  await desktop.page.getByRole("button", { name: "Reveal key", exact: true }).click();
  const key = await desktop.page.getByLabel("Revealed Engine API key", { exact: true }).inputValue();
  await desktop.page.getByRole("button", { name: "Hide key", exact: true }).click();
  assert.equal(await desktop.page.getByLabel("Revealed Engine API key").count(), 0);
  const operation = desktop.page.getByRole("combobox", { name: "API operation", exact: true });
  await operation.click();
  await desktop.page.getByRole("option", { name: "Text embeddings", exact: true }).click();
  return { origin, key };
}
async function execute(model, identity, label, examples, profile = embeddingProfile, oracle = reference) {
  const access = await api();
  const example = await desktop.page.getByLabel("API request example", { exact: true }).textContent();
  assert.ok(example.includes(identity), "API example must use the encoder chosen through Library");
  const started = performance.now();
  const actual = await desktop.app.evaluate(async (_electron, request) => {
    const response = await fetch(`${request.origin}/v1/embeddings`, {
      method: "POST", headers: { Authorization: `Bearer ${request.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: request.model, input: request.inputs,
        ...(request.profile === "checkpoint" ? { orvlet: { embedding_profile: "checkpoint" } } : {}) }),
      signal: AbortSignal.timeout(90_000),
    });
    return { status: response.status, response: await response.json() };
  }, { ...access, model: identity, inputs: examples.map((item) => item.text), profile });
  assert.equal(actual.status, 200, JSON.stringify(actual.response));
  assert.equal(actual.response.model, identity);
  assert.equal(actual.response.data.length, examples.length);
  if (profile === "checkpoint") assert.deepEqual(actual.response.orvlet?.embedding_pipeline, model.expectedPipeline);
  else assert.equal(actual.response.orvlet?.embedding_pipeline, undefined, "Checkpoint profile leaked into a default request");
  const errors = actual.response.data.map((row, index) => {
    assert.equal(row.index, index);
    assert.equal(row.embedding.length, examples[index].vector.length);
    const maximum = Math.max(...row.embedding.map((value, column) => Math.abs(value - examples[index].vector[column])));
    assert.ok(maximum <= oracle.vectorTolerance, `${label}: fixed vector tolerance ${maximum}`);
    if (profile === "orvlet" || model.checkpointNormalize)
      assert.ok(Math.abs(row.embedding.reduce((sum, value) => sum + value * value, 0) - 1) <= oracle.cosineTolerance,
        `${label}: vector normalization differs`);
    return maximum;
  });
  const dot = (left, right) => left.reduce((sum, value, index) => sum + value * right[index], 0);
  const score = (left, right) => profile === "checkpoint" && !model.checkpointNormalize
    ? dot(left, right) / (Math.sqrt(dot(left, left)) * Math.sqrt(dot(right, right))) : dot(left, right);
  const similarities = [];
  if (examples.length >= 3) {
    for (const index of [1, 2]) {
      const measured = score(actual.response.data[0].embedding, actual.response.data[index].embedding);
      const expected = score(examples[0].vector, examples[index].vector);
      assert.ok(Math.abs(measured - expected) <= oracle.cosineTolerance, `${label}: fixed similarity tolerance exceeded`);
      similarities.push({ measured, expected, error: Math.abs(measured - expected) });
    }
    assert.ok(similarities[0].measured > similarities[1].measured + 0.2, `${label}: meaningful paraphrase ranking failed`);
  }
  const tokens = examples.reduce((sum, item) => sum + item.tokens, 0);
  assert.deepEqual(actual.response.usage, { prompt_tokens: tokens, total_tokens: tokens });
  return { label, profile, maximumAbsoluteErrors: errors, similarities, endToEndMs: performance.now() - started, tokens, response: actual.response };
}
try {
  await launch();
  report.offlineProbe = await desktop.app.evaluate(async () => {
    try { await fetch("http://203.0.113.1:443/", { signal: AbortSignal.timeout(2_000) }); return "CONNECTED"; }
    catch (error) { return error.code ?? error.cause?.code; }
  });
  assert.equal(report.offlineProbe, "EOFFLINE");
  for (const model of reference.models) {
    const result = { rank: model.rank, repository: model.repository, revision: model.revision, cases: [] };
    report.models.push(result);
    const identity = await select(model);
    result.model = identity;
    await desktop.page.getByTestId("model-library-tab-engine").click();
    await desktop.page.getByTestId("engine-gpu-capture-arm").click();
    await desktop.page.getByTestId("engine-gpu-capture-cancel").waitFor();
    result.cases.push(await execute(model, identity, "captured reference batch", model.cases));
    if (embeddingProfile === "checkpoint") {
      const product = defaultReference.models.find((item) => item.rank === model.rank);
      result.cases.push(await execute(product, identity, "default request after checkpoint profile", product.cases, "orvlet", defaultReference));
    }
    await desktop.page.screenshot({ path: join(output, `api-rank-${model.rank}.png`) });
    await library();
    await desktop.page.getByTestId("model-library-tab-engine").click();
    result.memoryAfter = await desktop.page.getByTestId("engine-monitor-memory").textContent();
    await desktop.page.getByTestId("engine-monitor-request-gpu-trace").first().waitFor();
    result.traceAssociation = await desktop.page.getByTestId("engine-monitor-request")
      .filter({ has: desktop.page.getByTestId("engine-monitor-request-gpu-trace") }).first().textContent();
    result.persistedBeforeRestart = JSON.parse(await readFile(settingsPath, "utf8")).orvletEmbeddingModel;
    assert.equal(result.persistedBeforeRestart, identity);
    assert.equal(await quitDesktop(desktop.app), 0);
    desktop = undefined; clearTimeout(watchdog);
    clearInterval(sampler);
    await launch();
    const restoredRow = desktop.page.locator(`[data-testid="model-library-row"][data-model-id="${identity}"]`);
    await restoredRow.waitFor({ timeout: 90_000 });
    const restored = await restoredRow.getAttribute("data-model-id");
    assert.equal(restored, identity);
    assert.equal(await restoredRow.getByTestId("model-library-use-for-embeddings").getAttribute("aria-pressed"), "true",
      "The saved choice must be active before any reselection");
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).orvletEmbeddingModel, identity);
    result.cases.push(await execute(model, identity, "same-profile cold restart", model.cases.slice(0, 1)));
    result.sameProfileRestart = true;
    await retain();
  }
  report.traces = await collectTextTaskTraces(join(output, "traces"), output, hash);
  assert.ok(report.traces.length > 0, "Capture must contain actual files");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  throw error;
} finally {
  clearTimeout(watchdog); clearInterval(sampler);
  if (desktop?.app) await quitDesktop(desktop.app).catch(() => desktop.app.process().kill("SIGKILL"));
  await retain();
  console.log(JSON.stringify({ passed: report.passed, models: report.models.length, output }));
}
