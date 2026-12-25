// Real-app acceptance for the screen-reader live announcements (specs/keyboard-navigation.md,
// "Live announcements"; row 1652): in one asserting run the two live regions of the built desktop
// app record "‹task› is working", "Approval needed in ‹task›: ‹tool summary›" (once per approval
// interaction, with the permission mode on Ask before changes), "Plan ready for review in ‹task›"
// (plan mode, scripted ExitPlanMode) and "‹task› finished". Chromium's own accessibility tree (CDP
// Accessibility domain) is read at the approval to show what a screen reader is given. Disposable
// HOME, --use-mock-keychain, voice/computer use/companion off and a scripted OpenAI-compatible model
// on 127.0.0.1. VoiceOver itself is not driven (owner check).
// Run: lane.sh app <who> -- pnpm exec tsx tests/screen-reader-announcements-real-app.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { helpers as pageHelpers, lastUserText, waitUntil } from "./fixtures/composer-v508-helpers.mjs";

const outArg = process.argv.indexOf("--out");
const output = outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-screen-reader-announcements";
await mkdir(output, { recursive: true });

const TITLE = "Fixture title";
// The sessions index carries only the tool name, so the summary is the tool's action line.
const APPROVAL_MESSAGE = `Approval needed in ${TITLE}: Change a file`;
const WRITES = ["notes-1.txt", "notes-2.txt"];
const report = { row: 1652, checks: [], errors: [], screenshots: [], interactions: [] };
let workspace;
let planCalled = false;
const model = await startScriptedModel((text, body, offersTools) => {
  if (!offersTools) return { text: TITLE };
  const user = lastUserText(body);
  if (user.includes("PLAN-SOURCE") && !planCalled) {
    planCalled = true;
    return { toolCall: { id: "plan-1", name: "ExitPlanMode", arguments: { plan: "1. Read the code\n2. Fix the bug" } } };
  }
  if (user.includes("WRITE-SOURCE")) {
    // One Write per file, in order, each waiting for its own approval; then the answer. A file
    // named anywhere in the request history was already asked for.
    const next = WRITES.find((file) => !text.includes(file));
    if (next) return { toolCall: { id: `write-${next}`, name: "Write", arguments: { file_path: join(workspace, next), content: `announcement fixture ${next}\n` } } };
    return { text: "Both files written." };
  }
  return { text: "Fixture reply." };
});
const check = (name, details = {}) => {
  report.checks.push({ name, passed: true, ...details });
  console.log(`PASS ${name}`);
};
const SETTING = {
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  computerUseEnabled: false,
  browserUseChromeEnabled: false,
  voiceInputEnabled: false,
  voiceWakeWordEnabled: false,
  voiceModeGlobalShortcutEnabled: false,
  globalDictationShortcutEnabled: false,
  voiceScreenContextEnabled: false,
  companionPetEnabled: false,
  orvletEngineKeepRunning: false,
  promptSuggestions: { nextPrompt: false },
};
let desktop;
try {
  // The full prompt profile offers the ExitPlanMode tool.
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  workspace = fixture.workspace;
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      ...SETTING,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  desktop = await launchDesktop({
    modelPort: model.port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "screen-reader-announcements",
    reuseFixture: fixture,
    watchdogMs: 600_000,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  });
  const { page } = desktop;
  const h = pageHelpers(page, { output, report, home: desktop.home });
  const { input } = h;
  // Every text the two live regions are given, recorded as it is set.
  await page.evaluate(() => {
    window.__orvletLiveLog = [];
    const seen = new WeakSet();
    const watch = (region) => {
      if (seen.has(region)) return;
      seen.add(region);
      new MutationObserver(() => {
        const text = region.textContent ?? "";
        if (text) window.__orvletLiveLog.push({ politeness: region.getAttribute("data-orvlet-live-region"), text, at: Date.now() });
      }).observe(region, { childList: true, characterData: true, subtree: true });
    };
    document.querySelectorAll("[data-orvlet-live-region]").forEach(watch);
    new MutationObserver(() => document.querySelectorAll("[data-orvlet-live-region]").forEach(watch)).observe(document.body, { childList: true });
  });
  const liveLog = () => page.evaluate(() => window.__orvletLiveLog.map((entry) => `${entry.politeness}: ${entry.text}`));
  const count = async (pattern) => (await liveLog()).filter((line) => pattern.test(line)).length;
  const approvalPattern = /Approval needed in /u;

  // The region as Chromium exposes it to assistive technology (what VoiceOver reads).
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("Accessibility.enable");
  const axRegion = async (id) => {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` });
    if (!nodeId) return null;
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: true });
    const { node: dom } = await cdp.send("DOM.describeNode", { nodeId });
    const self = nodes.find((node) => node.backendDOMNodeId === dom.backendNodeId) ?? nodes[0];
    const property = (name) => self?.properties?.find((entry) => entry.name === name)?.value?.value;
    const texts = nodes.filter((node) => self?.childIds?.includes(node.nodeId)).map((node) => node.name?.value ?? "");
    return { role: self?.role?.value, ignored: self?.ignored, live: property("live"), atomic: property("atomic"), relevant: property("relevant"), name: self?.name?.value ?? "", childTexts: texts };
  };

  // ---- Turn 1: the task gets its title.
  await h.send("hello there", "Fixture reply.");
  await page.getByTestId("sidebar").getByText(TITLE, { exact: true }).first().waitFor({ timeout: 30_000 });
  const mode = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  report.permissionMode = mode;
  assert.equal(mode, "Permission mode: Ask before changes", "the default permission mode asks before changes");
  check("the task is titled and the permission mode is Ask before changes", { mode });

  // ---- Turn 2: two Write calls, each waiting for its own approval in Ask before changes.
  const panel = page.getByTestId("permission-panel");
  const allowOnce = panel.locator('[data-permission-option-kind="allowOnce"]');
  await input.click();
  await input.fill("WRITE-SOURCE create two notes files");
  await page.getByTestId("v4-composer-send").click();
  for (const [index, file] of WRITES.entries()) {
    await allowOnce.first().waitFor({ timeout: 30_000 });
    const panelText = (await panel.first().innerText()).replace(/\s+/gu, " ").trim();
    const announced = await waitUntil(page, async () => (await count(approvalPattern)) === index + 1, 10_000);
    // Held open: a later sessions-index frame of the same interaction must not announce it again.
    await page.waitForTimeout(3_000);
    const whilePending = await count(approvalPattern);
    const assertive = await axRegion("orvlet-live-region-assertive");
    await h.shot(`1652-approval-${index + 1}`);
    const entry = { file, panelText: panelText.slice(0, 300), announced, approvalEntriesWhilePending: whilePending, assertiveRegionAx: assertive };
    report.interactions.push(entry);
    assert.ok(announced, `approval ${index + 1} announced; live log ${JSON.stringify(await liveLog())}`);
    assert.equal(whilePending, index + 1, `approval ${index + 1} announced exactly once while it waited`);
    const approvals = (await liveLog()).filter((line) => approvalPattern.test(line));
    assert.equal(approvals.at(-1), `assertive: ${APPROVAL_MESSAGE}`, "the approval message, assertive, with the tool summary");
    assert.equal(assertive?.role, "alert", "Chromium exposes the assertive region as an alert");
    assert.equal(assertive?.live, "assertive");
    assert.equal(assertive?.atomic, true);
    assert.ok([assertive.name, ...assertive.childTexts].some((text) => text.includes(APPROVAL_MESSAGE)), `the accessibility tree holds the message: ${JSON.stringify(assertive)}`);
    // Answer it the way the user does: focus Allow once and press Enter.
    await allowOnce.first().focus();
    // Focus entering the surface disarms answer keys for the 750 ms arming delay; wait for the
    // panel to report armed before pressing Enter (specs/tool-approvals.md).
    await waitUntil(page, async () => (await panel.first().getAttribute("data-approval-keys")) === "armed", 5_000);
    await allowOnce.first().press("Enter");
    await waitUntil(page, async () => (await readFile(join(workspace, file), "utf8").catch(() => null)) !== null, 15_000);
    entry.written = await readFile(join(workspace, file), "utf8").catch(() => null);
    assert.equal(entry.written, `announcement fixture ${file}\n`, `${file} was written after Allow once`);
  }
  await h.timeline().getByText("Both files written.").first().waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await waitUntil(page, async () => (await liveLog()).at(-1)?.includes(`${TITLE} finished`) ?? false, 5_000);
  await page.waitForTimeout(2_000);
  const afterWrites = await liveLog();
  report.liveRegionsAfterWrites = afterWrites;
  const lastApproval = afterWrites.findLastIndex((line) => approvalPattern.test(line));
  assert.equal(afterWrites.filter((line) => approvalPattern.test(line)).length, WRITES.length, "one approval announcement per interaction, none after the answers");
  assert.ok(afterWrites.slice(lastApproval + 1).some((line) => /^polite: .*Fixture title finished/u.test(line)), "finished announced after the approvals were answered");
  await h.shot("1652-approvals-answered-finished");
  check(`"${APPROVAL_MESSAGE}" announced assertively exactly once for each of two Write approvals; after Allow once the run finished and "${TITLE} finished" was announced`, { interactions: report.interactions.length });

  // ---- Turn 3: plan mode, scripted ExitPlanMode: plan ready for review, not an approval or question.
  await page.getByTestId("chat-mode-select-trigger").click();
  await page.getByTestId("chat-mode-select-item-plan").click();
  await page.waitForTimeout(500);
  await input.click();
  await input.fill("PLAN-SOURCE make a plan");
  await page.getByTestId("v4-composer-send").click();
  const planAnnounced = await page
    .waitForFunction(() => window.__orvletLiveLog.some((entry) => entry.text.includes("Plan ready for review in")), undefined, { timeout: 30_000 })
    .then(() => true, () => false);
  await page.waitForTimeout(3_000);
  report.planAssertiveRegionAx = await axRegion("orvlet-live-region-assertive");
  await h.shot("1652-plan-ready");
  assert.ok(planAnnounced, `plan ready announced; live log ${JSON.stringify(await liveLog())}`);
  assert.equal(await count(/Plan ready for review in Fixture title/u), 1, "plan ready announced once");
  assert.equal(await count(approvalPattern), WRITES.length, "the plan approval is not announced as a tool approval");
  await page.getByText("Exit plan mode and start implementation.").first().click();
  await page.waitForTimeout(1_000);
  await page.getByRole("button", { name: "Submit", exact: true }).click({ timeout: 3_000 }).catch(() => undefined);
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForTimeout(2_000);
  report.modeAfterPlan = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  check(`plan mode: the ExitPlanMode interaction is announced once as "Plan ready for review in ${TITLE}"`, { modeAfterPlan: report.modeAfterPlan });

  // ---- The whole run: all four announcements from this one asserting run.
  const log = await liveLog();
  report.liveRegions = log;
  const assertiveRegion = await page.evaluate(() => {
    const region = document.getElementById("orvlet-live-region-assertive");
    return region && { role: region.getAttribute("role"), live: region.getAttribute("aria-live"), atomic: region.getAttribute("aria-atomic") };
  });
  const politeRegion = await page.evaluate(() => {
    const region = document.getElementById("orvlet-live-region-polite");
    return region && { role: region.getAttribute("role"), live: region.getAttribute("aria-live"), atomic: region.getAttribute("aria-atomic") };
  });
  report.regions = { assertive: assertiveRegion, polite: politeRegion };
  assert.deepEqual(assertiveRegion, { role: "alert", live: "assertive", atomic: "true" });
  assert.deepEqual(politeRegion, { role: "status", live: "polite", atomic: "true" });
  assert.ok(log.some((line) => /^polite: .*Fixture title is working/u.test(line)), "working announced");
  assert.equal(log.filter((line) => line === `assertive: ${APPROVAL_MESSAGE}`).length, WRITES.length, "approval needed announced once per interaction");
  assert.equal(log.filter((line) => /^assertive: .*Plan ready for review in Fixture title/u.test(line)).length, 1, "plan ready announced once");
  assert.ok(log.filter((line) => /^polite: .*Fixture title finished/u.test(line)).length >= 2, "finished announced for the write turn and the plan turn");
  assert.equal(log.filter((line) => /waiting for your answer/u.test(line)).length, 0, "no interaction of this run was announced as a question");
  check(`one run announced "${TITLE} is working", "${APPROVAL_MESSAGE}" (twice, one per interaction), "Plan ready for review in ${TITLE}" and "${TITLE} finished" (VoiceOver pass is owner-gated)`, { entries: log.length });
  assert.deepEqual(desktop.pageErrors, []);
  check("no renderer page errors");
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  if (desktop) report.liveRegionsAtFailure = await desktop.page.evaluate(() => window.__orvletLiveLog ?? null).catch(() => null);
  if (desktop) report.visibleTextAtFailure = (await desktop.page.locator("body").innerText().catch(() => "")).slice(0, 4_000);
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.modelRequests = model.requests.map((request) => ({ offersTools: request.offersTools, chars: request.text.length }));
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
