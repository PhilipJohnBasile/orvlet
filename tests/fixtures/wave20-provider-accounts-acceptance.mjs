// Actual Electron Settings, Host credentials and real HTTP requests; synthetic identities only.
import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROVIDER_ID, MODEL_ID, STALE_MESSAGE, captureIdentity, createIdentities, startIdentityObserver,
  prepareHome, launchDesktop, openAccounts, backToTask, accountRow, headerLines,
  readProfile, credentialRecordKeys, readUsage, capture,
  activePane, submit, waitFor, waitForIdle, assistantTextInLatestTurn,
} from "./wave20-provider-accounts-helpers.mjs";

assert.equal(process.platform, "darwin"); assert.equal(process.arch, "arm64");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Provide a new explicit retained output directory");
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? fileURLToPath(new URL("../../", import.meta.url)));
const desktopPath = resolve(process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"));
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: true, mode: 0o700 });
assert.equal(await stat(join(output, "run.json")).catch(() => null), null, "Preserve prior acceptance receipts; choose a fresh output directory");
const identities = createIdentities();
const report = { row: 849, phase: "prepared", passed: false, fullRowQualified: false,
  sourceRoot, desktopPath, appLaunches: 0, pageErrors: 0, checks: [],
  scope: "Actual unpackaged Electron Settings account A/B/A credential and organization/project-header routing, restart persistence, rename/inactive removal, and stale prepared-request suppression through the real Host pre-attempt auth boundary.",
  limitations: [
    "Identities and responses belong to a separate scripted loopback HTTP server; no real provider account, OAuth login, external identity or model inference is qualified.",
    "One disposable local Host/profile and one provider; global account switching only. No per-task account selection, profile isolation or remote Host acceptance.",
    "Electron uses the existing mock-keychain launch mode and the production encrypted Host credential store. Real OS Keychain prompts and installed/signed/notarized release behavior remain unqualified.",
    "The stale-request probe is one real in-flight request followed by a bounded503 response after a UI account switch; it qualifies the normal retry authentication boundary.",
  ],
};
let observer; let fixture; let desktop; let failure; let sessionId;
const watchdog = setTimeout(() => desktop?.kill(), 480_000);
async function checkpoint(phase) {
  report.phase = phase;
  if (observer) report.requests = observer.requests;
  await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(`row849 desktop: ${phase}`);
}
function check(name, details) { report.checks.push({ name, passed: true, ...details }); }
async function quit() { if (desktop) { await desktop.quit(); desktop = undefined; } }
async function launch() { desktop = await launchDesktop({ fixture, sourceRoot, desktopPath, report }); }
async function profile() { return readProfile(fixture, identities); }
async function useAccount(name) {
  await accountRow(desktop.page, name).getByRole("button", { name: "Use", exact: true }).click();
  const saved = await waitFor(async () => {
    const saved = await profile();
    return saved.accounts?.entries.find((entry) => entry.id === saved.accounts.activeId)?.name === name ? saved : false;
  }, `Host persisted active account ${name}`);
  await accountRow(desktop.page, name).getByText("Active", { exact: true }).waitFor();
  return saved;
}
async function routedTurn(marker, expectedAccount) {
  const page = desktop.page;
  const before = sessionId ? await readUsage(fixture, sessionId) : [];
  await submit(page, `${marker}\nReply briefly. Do not use tools.`);
  const pane = await activePane(page);
  await waitFor(async () => (await assistantTextInLatestTurn(pane)).includes(`ROW849_RESPONSE_${expectedAccount}_${marker}`), "actual routed response text", 90_000);
  await waitForIdle(page, "routed task completed", 90_000);
  sessionId = await pane.getAttribute("data-session-id"); assert.match(sessionId, /^sess_/u);
  const evidence = await waitFor(async () => {
    const rows = await readUsage(fixture, sessionId);
    return rows.find((row) => !before.some((old) => old.id === row.id) && row.provider_id === PROVIDER_ID
      && row.model_id === MODEL_ID && row.status === "completed" && row.finish_reason === "stop") || false;
  }, "completed real Host request usage");
  const requests = observer.requests.filter((request) => request.stream && request.marker === marker);
  assert.equal(requests.length, 1, "One physical request serves this normal routed turn");
  assert.equal(requests[0].account, expectedAccount); assert.equal(requests[0].credentialsMatched, true);
  assert.equal(requests[0].exclusiveHeaders, true); assert.equal(evidence.tool_call_count, 0);
  return { marker, expectedAccount, request: requests[0], usage: evidence, sessionId };
}

try {
  report.build = await captureIdentity({ sourceRoot, desktopPath });
  observer = await startIdentityObserver(identities);
  fixture = await prepareHome(observer.port);
  report.disposableProfile = fixture.home; report.profileRetained = true;
  await checkpoint("verified candidate; configure account A in actual Settings");
  await launch(); await openAccounts(desktop.page);
  const key = desktop.page.getByTestId("model-provider-api-key-input");
  await key.fill(identities.A.key); await key.press("Tab");
  await waitFor(async () => (await profile()).activeCredentialRef || false, "Host saved account A credential");
  await desktop.page.getByTestId("model-provider-accounts").waitFor();
  const advanced = desktop.page.getByTestId("model-provider-advanced");
  if ((await advanced.getAttribute("open")) === null) await advanced.locator("summary").click();
  await advanced.getByRole("button", { name: "Add headers", exact: true }).click();
  await advanced.getByTestId("model-provider-headers-input").fill(headerLines(identities.A));
  await advanced.getByRole("button", { name: "Save headers", exact: true }).click();
  const savedA = await waitFor(async () => {
    const value = await profile(); return value.headerNames.length === 3 ? value : false;
  }, "Host saved account A organization/project headers");
  assert.equal(await key.inputValue(), "", "Saved credential is not returned to the renderer input");
  report.accountAScreenshot = await capture(desktop.page, output, "account-a-configured");
  await backToTask(desktop.page);
  const firstA = await routedTurn("ROW849_FIRST_A", "A");

  await checkpoint("add account B through Accounts form");
  await openAccounts(desktop.page);
  await desktop.page.getByTestId("model-provider-account-add-open").click();
  await desktop.page.getByLabel("Name of the current account", { exact: true }).fill("Account A");
  await desktop.page.getByTestId("model-provider-account-name").fill("Account B");
  await desktop.page.getByTestId("model-provider-account-key").fill(identities.B.key);
  await desktop.page.getByTestId("model-provider-account-headers").fill(headerLines(identities.B));
  await desktop.page.getByTestId("model-provider-account-add").click();
  const savedB = await waitFor(async () => {
    const value = await profile(); return value.accounts?.entries.length === 2
      && value.accounts.entries.find((entry) => entry.id === value.accounts.activeId)?.name === "Account B" ? value : false;
  }, "UI added and activated account B");
  const entryA = savedB.accounts.entries.find((entry) => entry.name === "Account A");
  const entryB = savedB.accounts.entries.find((entry) => entry.name === "Account B");
  await accountRow(desktop.page, "Account B").getByText("Active", { exact: true }).waitFor();
  await desktop.page.getByTestId("model-provider-account-form").waitFor({ state: "hidden" });
  assert.equal(entryA.credentialRef, savedA.activeCredentialRef);
  assert.notEqual(entryA.credentialRef, entryB.credentialRef);
  const keys = await credentialRecordKeys(fixture, identities);
  assert.ok(keys.includes(entryA.credentialRef) && keys.includes(entryB.credentialRef));
  assert.equal(await accountRow(desktop.page, "Account B").getByRole("button", { name: "Remove Account B", exact: true }).count(), 0);
  report.accountBScreenshot = await capture(desktop.page, output, "account-b-active");
  await backToTask(desktop.page);
  const firstB = await routedTurn("ROW849_FIRST_B", "B");
  await openAccounts(desktop.page); await useAccount("Account A"); await backToTask(desktop.page);
  const returnedA = await routedTurn("ROW849_RETURN_A", "A");
  check("Actual Settings A to B to A routes separate keys and organization/project headers", {
    turns: [firstA, firstB, returnedA], separateCredentialRecords: true, noPlaintextProviderValues: true,
  });

  await checkpoint("switch accounts while a real prepared request awaits a retryable response");
  const staleMarker = "ROW849_STALE_PREPARED_A";
  const usageBeforeStale = await readUsage(fixture, sessionId);
  observer.holdNext(staleMarker);
  await submit(desktop.page, `${staleMarker}\nReply briefly.`);
  await waitFor(() => observer.requests.find((request) => request.marker === staleMarker && request.stream && request.held), "prepared A request reached actual loopback peer");
  await openAccounts(desktop.page); await useAccount("Account B");
  observer.releaseHeldWith503();
  await backToTask(desktop.page);
  const pane = await activePane(desktop.page);
  await pane.getByText(STALE_MESSAGE, { exact: false }).first().waitFor({ timeout: 90_000 });
  await waitForIdle(desktop.page, "stale request refused", 90_000);
  const staleUsage = await waitFor(async () => (await readUsage(fixture, sessionId)).find((row) =>
    !usageBeforeStale.some((old) => old.id === row.id) && row.status === "error" && row.stale_binding_error === 1) || false,
  "Host stale-binding failure persisted");
  assert.equal(observer.requests.filter((request) => request.marker === staleMarker && request.stream).length, 1,
    "No retry reaches the provider with old or substituted credentials");
  check("Prepared request is refused after UI account switch before another network attempt", {
    firstAccount: "A", selectedAccountBeforeRetry: "B", physicalRequestCount: 1, staleUsage,
    screenshot: await capture(desktop.page, output, "stale-request-refused"),
  });
  const recoveredB = await routedTurn("ROW849_FRESH_B_AFTER_REFUSAL", "B");
  check("A freshly prepared request uses the new active account", recoveredB);

  await openAccounts(desktop.page); await useAccount("Account A");
  const inactiveB = desktop.page.getByTestId(`model-provider-account-${entryB.id}`);
  await inactiveB.getByRole("button", { name: "Rename Account B", exact: true }).click();
  await inactiveB.getByLabel("Account name", { exact: true }).fill("Account B renamed");
  await inactiveB.getByRole("button", { name: "Save", exact: true }).click();
  await waitFor(async () => (await profile()).accounts.entries.some((entry) => entry.name === "Account B renamed"), "inactive account renamed");
  const beforeRestart = await profile(); report.beforeRestart = beforeRestart;
  await backToTask(desktop.page); await quit();
  await checkpoint("restart preserves active account and both saved records");
  await launch(); await openAccounts(desktop.page);
  const afterRestart = await profile(); assert.deepEqual(afterRestart, beforeRestart);
  assert.match(await accountRow(desktop.page, "Account A").innerText(), /Active/u);
  await accountRow(desktop.page, "Account B renamed").waitFor();
  await backToTask(desktop.page);
  await desktop.page.locator(`[data-task-item-key*="${sessionId}"]`).first().click();
  await waitFor(async () => (await (await activePane(desktop.page)).getAttribute("data-session-id")) === sessionId, "same task after restart");
  const restartedA = await routedTurn("ROW849_RESTART_A", "A");
  check("Restart preserves active A, renamed inactive B and usable credentials", { turn: restartedA,
    sameProviderProfileHash: true, profileSha256: afterRestart.sha256 });

  await checkpoint("remove inactive B through visible confirmation");
  await openAccounts(desktop.page);
  const renamedB = accountRow(desktop.page, "Account B renamed");
  await renamedB.getByRole("button", { name: "Remove Account B renamed", exact: true }).click();
  await renamedB.getByText("Its key is deleted from the credential store.", { exact: false }).waitFor();
  await renamedB.getByRole("button", { name: "Remove", exact: true }).click();
  const removed = await waitFor(async () => {
    const value = await profile(); const records = await credentialRecordKeys(fixture, identities);
    return value.accounts.entries.length === 1 && !records.includes(entryB.credentialRef) ? { value, records } : false;
  }, "Host committed inactive removal and deleted its encrypted credential record");
  assert.equal(removed.value.accounts.activeId, entryA.id);
  assert.equal(removed.value.activeCredentialRef, entryA.credentialRef);
  assert.ok(removed.records.includes(entryA.credentialRef));
  assert.equal(await accountRow(desktop.page, "Account B renamed").count(), 0);
  const removedScreenshot = await capture(desktop.page, output, "inactive-account-removed");
  await backToTask(desktop.page);
  const finalA = await routedTurn("ROW849_AFTER_REMOVAL_A", "A");
  check("Inactive removal deletes B record while preserving active A requests", {
    removedAccountId: entryB.id, removedCredentialRecord: true, activeRecordPreserved: true,
    turn: finalA, screenshot: removedScreenshot,
  });
  report.finalProfile = await profile(); report.sessionId = sessionId;
  await quit();
  assert.deepEqual(observer.failures, []); assert.equal(report.pageErrors, 0);
  report.finalBuild = await captureIdentity({ sourceRoot, desktopPath });
  for (const group of ["sourceHashes", "fixtureHashes", "artifacts"])
    assert.deepEqual(report.finalBuild[group], report.build[group], `${group} stayed frozen during acceptance`);
  report.passed = true;
  await checkpoint("passed-bounded-loopback-account-routing");
} catch (error) {
  failure = error;
  report.failure = { phase: report.phase, name: error.name ?? "Error", message: String(error.message ?? error).split(/\r?\n/u)[0] };
  if (desktop?.page) report.failureScreenshot = await capture(desktop.page, output, "failure").catch(() => undefined);
  process.exitCode = 1; await checkpoint("failed");
} finally {
  clearTimeout(watchdog);
  if (desktop) await quit().catch(() => desktop?.kill());
  if (observer) { report.observerFailures = observer.failures; await observer.close(); }
  if (fixture) {
    report.disposableProfile = fixture.home; report.profileRetained = true;
    if (sessionId) report.finalUsage = await readUsage(fixture, sessionId).catch(() => undefined);
    await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  }
}
if (failure) console.error(`Row 849 failed during ${report.failure.phase}; inspect the private receipt.`);
