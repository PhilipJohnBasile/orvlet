// Real-app acceptance for the task announcements of row 1652 (specs/keyboard-navigation.md, "Live
// announcements"): in one asserting run, the two live regions of the built desktop app record
// "‹task› is working", "Approval needed in ‹task›: ‹tool summary›" (assertive, once per interaction),
// "‹task› finished" after the approval is answered, and "Plan ready for review in ‹task›" in plan mode.
// Disposable HOME, --use-mock-keychain, voice/computer use/companion off, local runtime detection off,
// a scripted OpenAI-compatible model on 127.0.0.1. The VoiceOver pass stays an owner check.
// Run: lane.sh app <who> -- pnpm exec tsx tests/announcements-1652-real-app.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { packagedLaunch } from "./fixtures/desktop-acceptance-helpers.mjs";
import { pinnedDesktopLaunch, recordPinnedDesktopBuild } from "./fixtures/run-pinned-desktop.mjs";
import { lastUserText } from "./fixtures/composer-v508-helpers.mjs";
import { watchMacAnnouncements } from "./fixtures/native-announcements.row1652.mjs";

const outArg = process.argv.indexOf("--out");
const output = outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-announcements-1652";
await mkdir(output, { recursive: true });

const report = { row: 1652, checks: [], errors: [], screenshots: [] };
let workspace = "";
let writeCalled = false;
let planCalled = false;
const hasToolResult = (body) => (body.messages ?? []).some((message) => message?.role === "tool");
let failureCalls = 0;
const model = await startScriptedModel(async (_text, body, offersTools) => {
  if (!offersTools) return { text: "Fixture title" };
  const user = lastUserText(body);
  if (user.includes("FAILED-SOURCE")) {
    failureCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return { error: { status: 400, body: JSON.stringify({ error: { message: "Fixture request refused", type: "invalid_request_error" } }) } };
  }
  if (user.includes("RECOVERY-SOURCE")) return { text: "Back to work." };
  if (user.includes("APPROVAL-SOURCE")) {
    if (!writeCalled) {
      writeCalled = true;
      return { toolCall: { id: "write-1652", name: "Write", arguments: { file_path: join(workspace, "approval-1652.txt"), content: "approved write\n" } } };
    }
    if (hasToolResult(body)) return { text: "Wrote the file." };
  }
  if (user.includes("PLAN-SOURCE") && !planCalled) {
    planCalled = true;
    report.planToolOffered = (body.tools ?? []).some((tool) => (tool?.function?.name ?? tool?.name) === "ExitPlanMode");
    return { toolCall: { id: "plan-1652", name: "ExitPlanMode", arguments: { plan: "1. Read the code\n2. Fix the bug" } } };
  }
  return { text: "Fixture reply." };
});
const check = (name, details = {}) => {
  report.checks.push({ name, passed: true, ...details });
  console.log(`PASS ${name}`);
};
let desktop;
let native;
try {
  // The full prompt profile offers ExitPlanMode.
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  workspace = fixture.workspace;
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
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
      lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
      recentProjects: [workspace],
    }),
  );
  const pin = await pinnedDesktopLaunch();
  if (pin.packagedExecutable) await packagedLaunch(pin.packagedExecutable);
  desktop = await launchDesktop({
    modelPort: model.port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "announcements-1652",
    reuseFixture: fixture,
    watchdogMs: 600_000,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  });
  const { page } = desktop;
  await recordPinnedDesktopBuild(desktop.app, report, pin);
  if (process.argv.includes("--native-accessibility")) native = await watchMacAnnouncements(desktop, output, report);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Accessibility.enable");
  const props = (node) => Object.fromEntries(node.properties.map(({ name, value }) => [name, value.value]));
  // Read the actual exposed nodes as well as the DOM. A hidden aria-live region can still mutate.
  const exposed = async (politeness, expected) => {
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const role = politeness === "polite" ? "status" : "alert";
    const region = nodes.find((node) =>
      !node.ignored && node.role?.value === role && props(node).live === politeness &&
      props(node).atomic === true && nodes.some((child) => child.parentId === node.nodeId &&
        !child.ignored && child.role?.value === "StaticText" && expected.test(child.name?.value ?? "")));
    if (!region) {
      const present = nodes.filter((node) => !node.ignored && node.role?.value === role)
        .map((node) => ({ ...props(node), children: nodes.filter((c) => c.parentId === node.nodeId).map((c) => c.name?.value) }));
      throw new Error("Missing exposed " + role + " for " + expected.source + " " + JSON.stringify(present));
    }
    check("An atomic " + role + " exposes " + expected.source + " in the accessibility tree", { politeness });
  };
  const input = page.getByTestId("v4-composer-input");
  const timeline = () => page.getByTestId("v4-timeline");
  const shot = async (name) => {
    const path = join(output, `${String(report.screenshots.length + 1).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path });
    report.screenshots.push(path);
  };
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
  const waitLog = (pattern, label, timeout = 30_000) =>
    page
      .waitForFunction((source) => window.__orvletLiveLog.some((entry) => new RegExp(source, "u").test(`${entry.politeness}: ${entry.text}`)), pattern.source, { timeout })
      .catch(async () => {
        throw new Error(`${label} not announced; live log ${JSON.stringify(await liveLog())}`);
      });

  // A first turn gives the task its title ("Fixture title").
  await input.click();
  await input.fill("hello there");
  await page.getByTestId("v4-composer-send").click();
  await timeline().getByText("Fixture reply.").first().waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForTimeout(1_500);

  // The permission mode is the default, Ask before changes.
  report.modeBeforeApproval = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  assert.equal(report.modeBeforeApproval, "Permission mode: Ask before changes");

  report.keys = {};
  const composerActive = () => input.evaluate((node) => node === document.activeElement || node.contains(document.activeElement));
  const conversation = (locator) => locator.evaluate((node) => {
    const pane = node.closest('[data-session-id][data-testid^="v4-session-pane-"]');
    return [pane?.dataset.testid, pane?.dataset.sessionId];
  });
  const assertReturn = async (label, expected) => {
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="v4-composer-input"]') != null,
      undefined, { timeout: 5000 });
    assert.ok(expected.every(Boolean));
    assert.deepEqual(await conversation(input), expected);
    assert.ok(await composerActive());
    check("Focus returned unaided to the composer after " + label);
  };
  // ---- A Write call needs approval: announced once, assertively, with the tool summary.
  const beforeApproval = (await liveLog()).length;
  await input.click();
  await input.fill("APPROVAL-SOURCE write the file");
  assert.ok(await composerActive());
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("permission-panel");
  await panel.first().waitFor({ timeout: 60_000 });
  await waitLog(/^assertive: Approval needed in Fixture title: .+/u, "approval needed");
  await exposed("assertive", /Approval needed in Fixture title/u);
  report.permissionPanelText = (await panel.first().innerText()).slice(0, 800);
  // Hold the panel open so any repeated announcement of the same interaction would be recorded.
  await page.waitForTimeout(4_000);
  await shot("approval-needed");
  const whileWaiting = (await liveLog()).slice(beforeApproval);
  const approvalEntries = whileWaiting.filter((line) => line.includes("Approval needed in"));
  report.approvalAnnouncement = approvalEntries;
  assert.equal(approvalEntries.length, 1, `approval announced once: ${JSON.stringify(whileWaiting)}`);
  assert.match(approvalEntries[0], /^assertive: Approval needed in Fixture title: .+/u);
  assert.ok(whileWaiting.some((line) => line.startsWith("polite: ") && line.includes("Fixture title is working")), "working announced before the approval");
  check("1652 a Write call in Ask before changes is announced once, assertively, as approval needed with the tool summary", { announcement: approvalEntries[0] });

  // Answer the approval (Allow once); the run finishes and that is announced.
  const allowOnce = panel.locator('[data-permission-option-kind="allowOnce"]').first();
  const reach = async (locator, key) => {
    assert.ok(await composerActive(), "Inline request left keyboard focus in the composer");
    const path = report.keys[key] = [];
    const enter = async () => {
      path.push("Shift+F6");
      await page.keyboard.press("Shift+F6");
      await page.waitForFunction(() => document.activeElement?.matches('[data-focus-area="approval"] [role="option"]'),
        undefined, { timeout: 3000 });
      assert.ok(await locator.evaluate((node) => document.activeElement === node), key);
    };
    await enter();
    path.push("F6");
    await page.keyboard.press("F6");
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="v4-composer-input"]') != null,
      undefined, { timeout: 3000 });
    assert.ok(await composerActive());
    await enter();
    check("Shift+F6 reached the " + key + " and F6 returned to the composer without answering");
  };
  const approvalPane = await conversation(allowOnce);
  await reach(allowOnce, "approval");
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => {
    const active = document.activeElement;
    return active?.role === "option" && active.closest('[data-testid="permission-panel"]') && !active.matches('[data-permission-option-kind="allowOnce"]');
  }, undefined, { timeout: 3000 });
  await page.keyboard.press("ArrowUp");
  await page.waitForFunction(() => document.activeElement?.matches('[data-permission-option-kind="allowOnce"]'), undefined, { timeout: 3000 });
  check("Approval options respond to Arrow Down and Arrow Up without executing a choice");
  // Focus entering the surface disarms answer keys for the 750 ms arming delay; wait for the
  // panel to report armed after the focus change before pressing Enter.
  await page.locator('[data-testid="permission-panel"][data-approval-keys="armed"]').waitFor({ timeout: 30_000 });
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  const focused = nodes.find((node) => !node.ignored && node.role?.value === "option" && props(node).focused);
  assert.ok(await allowOnce.evaluate((element) => document.activeElement === element));
  assert.equal(focused?.name?.value, "Allow");
  assert.equal(focused.description?.value, "Allow only this time", "assistive technology receives the approval scope");
  assert.equal(focused.role.value, "option");
  assert.notEqual(props(focused).disabled, true);
  check("Keyboard focus reached the enabled Allow once option");
  await page.keyboard.press("Enter");
  await panel.first().waitFor({ state: "hidden", timeout: 30_000 });
  await assertReturn("approval", approvalPane);
  await timeline().getByText("Wrote the file.").first().waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForTimeout(2_000);
  report.writtenFile = await readFile(join(workspace, "approval-1652.txt"), "utf8");
  assert.equal(report.writtenFile, "approved write\n", "the approved write ran");
  const afterApproval = (await liveLog()).slice(beforeApproval);
  const approvalIndex = afterApproval.findIndex((line) => line.includes("Approval needed in"));
  report.approvalTurnLog = afterApproval;
  assert.equal(afterApproval.filter((line) => line.includes("Approval needed in")).length, 1, "still announced once after answering");
  assert.ok(afterApproval.slice(approvalIndex + 1).some((line) => line.startsWith("polite: ") && line.includes("Fixture title finished")), "finished announced after the approval");
  await exposed("polite", /Fixture title finished/u);
  await shot("approval-answered-finished");
  check("1652 after Allow once the write ran and the run was announced as finished", { file: "approval-1652.txt" });

  // ---- Plan mode: the plan approval is announced as plan ready for review, once.
  const beforePlan = (await liveLog()).length;
  await page.getByTestId("chat-mode-select-trigger").click();
  await page.getByTestId("chat-mode-select-item-plan").click();
  await page.waitForTimeout(500);
  await input.click();
  await input.fill("PLAN-SOURCE make a plan");
  assert.ok(await composerActive());
  await page.keyboard.press("Enter");
  await waitLog(/^assertive: Plan ready for review in Fixture title/u, "plan ready");
  await page.waitForTimeout(3_000);
  await exposed("assertive", /Plan ready for review in Fixture title/u);
  await shot("plan-ready");
  const planCard = page.locator('[data-elicitation-dialog-card="true"]');
  const accept = planCard.locator('button[role=option]').filter({ hasText: "Exit plan mode and start implementation." }).first();
  await accept.waitFor({ timeout: 5000 });
  const planPane = await conversation(accept);
  assert.deepEqual(planPane, approvalPane);
  await reach(accept, "plan");
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => document.activeElement?.role === "option" && !document.activeElement.textContent.includes("Exit plan mode and start implementation."), undefined, { timeout: 3000 });
  await page.keyboard.press("ArrowUp");
  await page.waitForFunction(() => document.activeElement?.role === "option" && document.activeElement.textContent.includes("Exit plan mode and start implementation."), undefined, { timeout: 3000 });
  report.beforePlanArming = await planCard.getAttribute("data-approval-keys");
  await page.locator('[data-elicitation-dialog-card="true"][data-approval-keys="armed"]').waitFor({ timeout: 8000 });
  report.atPlanAnswer = await planCard.getAttribute("data-approval-keys");
  const planOption = (await cdp.send("Accessibility.getFullAXTree")).nodes.find((node) => !node.ignored && node.role?.value === "option" && props(node).focused);
  assert.match(planOption?.name?.value ?? "", /Approve/u);
  assert.notEqual(props(planOption).disabled, true);
  check("Plan options respond to arrow keys and the accessible selection is Approve");
  await page.keyboard.press("Enter");
  await planCard.waitFor({ state: "hidden", timeout: 8000 });
  await assertReturn("the plan", planPane);
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForTimeout(2_000);
  const planLog = (await liveLog()).slice(beforePlan);
  report.planTurnLog = planLog;
  report.modeAfterPlan = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  assert.equal(planLog.filter((line) => line.includes("Plan ready for review in")).length, 1, "plan ready announced once");
  assert.equal(planLog.filter((line) => line.includes("Approval needed in")).length, 0, "the plan approval is not announced as an approval");
  const planIndex = planLog.findIndex((line) => line.includes("Plan ready for review in"));
  assert.ok(planLog.slice(planIndex + 1).some((line) => line.includes("Fixture title finished")), "finished after the plan was approved");
  check("1652 plan mode: the plan approval is announced once as plan ready for review, then finished", { planToolOffered: report.planToolOffered, modeAfterPlan: report.modeAfterPlan });

  // Observe an actual failed provider request, then return to working and finished in the same task.
  await input.fill("FAILED-SOURCE demonstrate the failure announcement");
  await page.getByTestId("v4-composer-send").click();
  await waitLog(/^assertive: Fixture title failed/u, "failed");
  assert.equal(failureCalls, 1);
  await exposed("assertive", /Fixture title failed/u);
  const afterFailure = (await liveLog()).length;
  await input.fill("RECOVERY-SOURCE continue with a valid request");
  await page.getByTestId("v4-composer-send").click();
  await timeline().getByText("Back to work.").first().waitFor({ timeout: 30_000 });
  await page.waitForFunction((index) => window.__orvletLiveLog.slice(index).some((item) =>
    item.politeness === "polite" && item.text.includes("Fixture title finished")), afterFailure);
  const recovery = (await liveLog()).slice(afterFailure);
  assert.ok(recovery.some((entry) => entry.startsWith("polite: ") && entry.includes("Fixture title is working")));
  await exposed("polite", /Fixture title finished/u);
  check("An unsuccessful turn was followed by an accessible working and finished cycle");
  await cdp.detach();
  if (native) {
    await native.verify();
    check("macOS received the atomic status and alert changes through failure and recovery");
  }

  // ---- One asserting run holds all four announcements.
  const log = await liveLog();
  report.liveRegions = log;
  assert.ok(log.some((line) => /^polite: .*Fixture title is working/u.test(line)), "working");
  assert.ok(log.some((line) => /^assertive: Approval needed in Fixture title: .+/u.test(line)), "approval needed");
  assert.ok(log.some((line) => line.startsWith("assertive: Plan ready for review in Fixture title")), "plan ready");
  assert.ok(log.some((line) => /^polite: .*Fixture title finished/u.test(line)), "finished");
  assert.deepEqual(desktop.pageErrors, [], "no renderer errors");
  check('1652 one run recorded "is working", "Approval needed in ‹task›: ‹tool summary›", "Plan ready for review" and "finished" (VoiceOver pass is owner-gated)', { entries: log.length });
} catch (error) {
  report.errors.push(error?.stack ?? String(error));
  console.error(error);
  if (desktop) {
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
    report.liveRegionsAtFailure = await desktop.page.evaluate(() => window.__orvletLiveLog ?? null).catch(() => null);
    report.visibleText = (await desktop.page.locator("body").innerText().catch(() => "")).slice(0, 4_000);
  }
} finally {
  report.modelRequests = model.requests.length;
  await native?.close();
  if (desktop) {
    report.pageErrors = desktop.pageErrors;
    await desktop.close();
  }
  model.close();
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, errors: report.errors.length }));
}
if (!report.passed) process.exitCode = 1;
