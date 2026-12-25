// Real installed-model Electron acceptance for row 601. Opt-in; no fake Model, API, or event injection.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INITIAL_CONTEXT, TRAINED_CONTEXT, PROVIDER_ID, GROWTH_NOTICE, REFUSAL_NOTICE,
  activePane, assistantTextInLatestTurn, submit, waitFor, waitForIdle,
  verifyRow601Build, prepareRow601Home, launchRow601, loadThroughUI, monitorContext,
  capture, hashFile, readSessionEvidence, retainedMessages, revealHistory,
  waitForRealTurn, inputTokens, readToolModeEvidence, assertTextOnlyRequests, readFailureObservations,
} from "./wave20-context-expansion-helpers.mjs";

assert.equal(process.platform, "darwin", "This native fixture requires macOS");
assert.equal(process.arch, "arm64", "This native fixture requires Apple Silicon");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Provide an explicit retained local run directory");
assert.ok(process.env.ORVLET_ACCEPTANCE_MODEL_FILE, "Provide the installed qualified GGUF file; no download is supported");
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? fileURLToPath(new URL("../../", import.meta.url)));
const desktopPath = resolve(process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"));
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
const sourceModel = resolve(process.env.ORVLET_ACCEPTANCE_MODEL_FILE);
const expectedEngineHash = process.env.ORVLET_ROW601_ENGINE_SHA256;
await mkdir(output, { recursive: true, mode: 0o700 });
const marker = `ROW601_RETAINED_${randomUUID().replaceAll("-", "")}`;
const report = { row: 601, passed: false, phase: "preflight", checks: [], pageErrors: 0,
  scope: "Actual unpackaged Electron task, Host-bound Engine authentication, installed GGUF Automatic growth, visible notice, retained transcript and clean restart/replay; explicit-cap notice observed separately.",
  limitations: ["One installed GGUF model on Apple Silicon; no provider-wide or release-package claim.",
    "The disposable model uses the public Tool calling Off setting; this run does not qualify agent tool reliability.",
    "Refusal phase is cancelled through normal Stop after the notice and does not qualify successful fallback generation.",
    "Synthetic input and a disposable profile only; no model download or real profile mutation."],
};
let fixture;
let desktop;
let failure;
const watchdog = setTimeout(() => desktop?.kill(), 720_000);

async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(`row601 desktop: ${phase}`);
}

async function launch() {
  desktop = await launchRow601({ fixture, sourceRoot, desktopPath, onPageError: () => report.pageErrors++ });
}
async function quit() { if (desktop) { await desktop.quit(); desktop = undefined; } }
async function sessionId() {
  return waitFor(async () => {
    const id = await (await activePane(desktop.page)).getAttribute("data-session-id");
    return id && id !== "draft" ? id : false;
  }, "persisted owning task identity");
}
async function evidence(id) {
  return waitFor(() => readSessionEvidence(fixture, id), "read-only persisted session evidence");
}
function check(name, details = {}) { report.checks.push({ name, passed: true, ...details }); }

try {
  report.build = await verifyRow601Build({ sourceRoot, desktopPath, expectedEngineHash });
  fixture = await prepareRow601Home(sourceModel, sourceRoot);
  report.model = { id: fixture.modelId, providerId: PROVIDER_ID, sourceSha256: fixture.modelHash,
    bytes: fixture.modelBytes, initialContext: INITIAL_CONTEXT, trainedContext: TRAINED_CONTEXT,
    installedAssetOnly: true, disposableCloneMatches: true, toolCalling: "off",
    personalModelProfile: fixture.modelProfile, personalModelProfileSha256: fixture.modelProfileHash,
    providerProfileSha256: fixture.providerHash };
  await checkpoint("candidate and installed model verified");
  await launch();
  report.initialLoad = await loadThroughUI(desktop.page, fixture.modelId);
  await submit(desktop.page, `${marker}\nThis is a context acceptance task. Remember this marker in the conversation. Reply only READY. Do not use tools or change files.`);
  await waitForRealTurn(desktop.page, await activePane(desktop.page), "initial real local-model turn", 120_000);
  const id = await sessionId();
  report.sessionId = id;
  let pane = await activePane(desktop.page);
  assert.ok((await assistantTextInLatestTurn(pane)).trim(), "The initial response is actual nonempty model output");
  assert.equal(await pane.getByText(GROWTH_NOTICE).count(), 0, "The small first turn remains within the initial window");
  const before = await evidence(id);
  report.before = before;
  check("Real Host/Engine task completed before overflow", { sessionId: id });

  await checkpoint("submit synthetic input beyond initial native window");
  const longInput = "Keep all earlier conversation. The following repeated sentences are task data. Do not call tools.\n"
    + "The red fox runs across the green field. ".repeat(4000)
    + "\nReply only FOX. Do not summarize the conversation or edit files.";
  await submit(desktop.page, longInput);
  const notice = pane.getByText(GROWTH_NOTICE).first();
  await notice.waitFor({ state: "visible", timeout: 90_000 });
  const growthText = await notice.innerText();
  const matched = GROWTH_NOTICE.exec(growthText);
  assert.ok(matched, "The actual transcript names the native serving-window growth");
  const previous = Number(matched[1].replaceAll(",", ""));
  const grown = Number(matched[2].replaceAll(",", ""));
  assert.equal(previous, INITIAL_CONTEXT);
  assert.ok(grown > previous && grown <= TRAINED_CONTEXT);
  report.growthObserved = { previous, grown, notice: growthText, inferenceCompleted: false };
  await checkpoint("visible growth observed; awaiting completed real inference");
  await waitForRealTurn(desktop.page, pane, "expanded real local-model generation", 240_000);
  assert.ok((await assistantTextInLatestTurn(pane)).trim(), "Expanded generation returned actual model text");
  await revealHistory(pane);
  assert.ok((await pane.innerText()).includes(marker), "Earlier user transcript remains visible after growth");
  assert.equal(await pane.getByText(REFUSAL_NOTICE).count(), 0, "Growth is not a refusal");
  const after = await evidence(id);
  retainedMessages(before, after);
  const longUsage = after.usage.filter((item) => item.provider_id === PROVIDER_ID && item.model_id === fixture.modelId
    && item.query_source === "main_turn" && item.status === "completed" && inputTokens(item) > INITIAL_CONTEXT
    && Number(item.output_tokens) > 0 && Number(item.tool_call_count) === 0
    && item.finish_reason === "stop" && !item.context_exceeded && !item.cancelled_by_user);
  assert.ok(longUsage.length > 0, "The real desktop recorded successful native inference beyond the initial window");
  assert.ok(longUsage.every((item) => inputTokens(item) <= grown),
    "Actual native input stayed within the admitted serving window");
  assert.equal(after.usage.filter((item) => item.query_source === "compact").length, 0,
    "Automatic growth preserved full history without a summarization request");
  report.growth = { previous, grown, notice: growthText, usage: longUsage,
    screenshot: await capture(desktop.page, output, "automatic-growth"), messageCount: after.messageIds.length };
  report.growth.engineView = await monitorContext(desktop.page, grown, true);
  report.afterGrowth = after;
  report.growthObserved.inferenceCompleted = true;
  report.textOnlyRequests = await readToolModeEvidence(fixture, id);
  assertTextOnlyRequests(report.textOnlyRequests);
  check("Visible Automatic growth and real inference beyond 32K retained the earlier transcript");

  const noticesBeforeRestart = await pane.getByText(GROWTH_NOTICE).count();
  await quit();
  // The Settings store normalizes JSON key order on shutdown; all configuration values must remain unchanged.
  assert.deepEqual(JSON.parse(await readFile(fixture.providerPath, "utf8")), fixture.providerConfiguration,
    "Growth did not change any provider or personal-model configuration value");
  report.providerProfileAfterGrowth = { sha256: await hashFile(fixture.providerPath),
    allConfigurationValuesUnchanged: true };
  await checkpoint("clean restart and persisted task replay");
  await launch();
  const task = desktop.page.locator(`[data-task-item-key*="${id}"]`).first();
  await task.waitFor();
  await task.click();
  await waitFor(async () => (await (await activePane(desktop.page)).getAttribute("data-session-id")) === id,
    "exact original task resumed");
  pane = await activePane(desktop.page);
  await revealHistory(pane);
  await pane.getByText(growthText, { exact: true }).first().waitFor({ state: "visible" });
  assert.equal(await pane.getByText(GROWTH_NOTICE).count(), noticesBeforeRestart, "Replay preserved the existing notice without duplication");
  assert.ok((await pane.innerText()).includes(marker), "The old transcript marker replays in the same task");
  retainedMessages(after, await evidence(id));
  report.replay = { sameSession: true, oldNoticeCount: noticesBeforeRestart,
    screenshot: await capture(desktop.page, output, "restart-replay") };
  check("Clean restart replayed the same task, notice and earlier messages");
  const beforeResumeUsage = (await evidence(id)).usage.map((item) => item.id);
  await submit(desktop.page, "Reply only REPLAY_READY. Do not use tools or change files.");
  await waitForRealTurn(desktop.page, pane, "real local-model request after restart", 240_000);
  const resumed = await evidence(id);
  assert.ok(resumed.usage.some((item) => !beforeResumeUsage.includes(item.id) && item.provider_id === PROVIDER_ID
    && item.model_id === fixture.modelId && item.query_source === "main_turn" && item.status === "completed"
    && item.output_tokens > 0 && Number(item.tool_call_count) === 0 && item.finish_reason === "stop"
    && !item.context_exceeded && !item.cancelled_by_user),
    "The resumed task completed a fresh real Engine request");
  retainedMessages(after, resumed);
  report.replay.afterRequest = resumed;
  report.textOnlyRequests = await readToolModeEvidence(fixture, id);
  assertTextOnlyRequests(report.textOnlyRequests);
  check("A fresh request after restart re-admitted native capacity and completed");

  await checkpoint("explicit cap refusal remains distinct from growth");
  // /new opens a draft and intentionally creates no persisted user turn.
  const newTaskComposer = desktop.page.getByTestId("v4-composer-input");
  await newTaskComposer.fill("/new");
  await newTaskComposer.press("Escape");
  await desktop.page.getByTestId("v4-composer-send").click();
  await waitFor(async () => (await (await activePane(desktop.page)).getAttribute("data-session-id")) === "draft", "separate refusal task");
  report.cappedLoad = await loadThroughUI(desktop.page, fixture.modelId, "32K");
  await submit(desktop.page, longInput);
  const refusalPane = await activePane(desktop.page);
  const refused = refusalPane.getByText(REFUSAL_NOTICE).first();
  await refused.waitFor({ state: "visible", timeout: 90_000 });
  const refusalText = await refused.innerText();
  assert.match(refusalText, /explicit context cap of 32768 tokens/u);
  assert.match(refusalText, /existing compaction setting applies/u);
  assert.equal(await refusalPane.getByText(GROWTH_NOTICE).count(), 0, "The capped task never claims growth");
  report.refusal = { notice: refusalText, nativeCap: INITIAL_CONTEXT,
    screenshot: await capture(desktop.page, output, "explicit-cap-refusal"), fallbackGenerationQualified: false };
  const stop = desktop.page.getByTestId("v4-stop");
  if (await stop.isVisible().catch(() => false)) {
    await stop.click(); report.refusal.cancelledAfterNotice = true;
  } else { report.refusal.cancelledAfterNotice = false; }
  await waitForIdle(desktop.page, "capped task stopped or completed", 60_000);
  report.refusal.engineView = await monitorContext(desktop.page, INITIAL_CONTEXT, false);
  check("Explicit native cap produced a visible refusal without a growth claim");

  await quit();
  assert.equal(report.pageErrors, 0, "No uncaught renderer errors occurred");
  assert.deepEqual(JSON.parse(await readFile(fixture.providerPath, "utf8")), fixture.providerConfiguration,
    "All provider and personal-model configuration values remained unchanged after restart and cap refusal");
  report.providerProfileAfterRun = { sha256: await hashFile(fixture.providerPath),
    allConfigurationValuesUnchanged: true };
  assert.equal(await hashFile(fixture.sourceModel), fixture.modelHash, "The installed source model remained unchanged");
  assert.equal(await hashFile(fixture.modelClone), fixture.modelHash, "The disposable model clone remained unchanged");
  const afterIdentity = await verifyRow601Build({ sourceRoot, desktopPath, expectedEngineHash });
  assert.deepEqual(afterIdentity.sourceHashes, report.build.sourceHashes, "Reviewed sources remained unchanged during acceptance");
  assert.deepEqual(afterIdentity.buildAssetHashes, report.build.buildAssetHashes, "Candidate assets remained unchanged during acceptance");
  report.passed = true;
  await checkpoint("passed");
} catch (error) {
  failure = error;
  report.failure = { phase: report.phase, name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message.split(/\r?\n/u, 1)[0] : "Unknown failure" };
  if (desktop?.page) report.failureScreenshot = await capture(desktop.page, output, "failure").catch(() => undefined);
  await checkpoint("failed");
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (desktop) { await quit().catch(() => { desktop?.kill(); desktop = undefined; }); }
  if (fixture) {
    report.disposableProfile = fixture.home;
    report.disposableProfileRetained = true;
    if (failure) report.failureObservations = await readFailureObservations(fixture, report.sessionId)
      .catch(() => ({ diagnosticReadFailed: true }));
    // Retain this task-created profile for audit/replay; no implicit directory deletion.
    await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  }
}
if (failure) console.error(`Row 601 desktop acceptance failed during ${report.failure.phase}; inspect the local receipt.`);
