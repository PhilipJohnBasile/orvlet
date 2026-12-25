// Lane w170 (specs/t3-community-requests.md): four T3 Code community requests in one real Electron
// run on a disposable profile and a scripted loopback model:
//   1. Assistant reply size (two replies at 14 px, then live at 20 px; Reset returns to the interface size).
//   2. Full-width composer (composer/toolbar grow, the message column keeps its transcript width).
//   3. Show ignored files (Files tree and @ picker; Git status is unchanged).
//   4. Compact sidebar rows (shorter rows, title/status readable).
// All four choices must survive a relaunch on the same home.
// Run through the fixture queue or: lane.sh app w170 -- timeout 1800 node --import tsx tests/fixtures/t3-community-requests-real-app.w170.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel, until } from "./desktop-session.mjs";

const output = resolve(
  process.env.ORVLET_FIXTURE_OUTPUT ?? process.env.ORVLET_TEST_OUT_DIR ?? "t3-community-requests-w170",
);
await mkdir(output, { recursive: true });

const report = {
  lane: "w170",
  scope:
    "Source Electron app on a disposable home/profile, scripted loopback model, Git fixture with an ignored file and directory",
  checks: [],
  measurements: {},
  errors: [],
  passed: false,
};
const check = (name, detail = {}) => {
  report.checks.push({ name, passed: true, ...detail });
  console.log("PASS", name);
};
const save = () => writeFile(join(output, "electron-report.json"), `${JSON.stringify(report, null, 2)}\n`);

const model = await startScriptedModel((text) => {
  // Turn 2 carries the whole transcript, so the later question is checked first.
  if (text.includes("Second question")) return { text: "Reply beta: the second answer." };
  if (text.includes("First question")) return { text: "Reply alpha: the first answer." };
  return { text: "Fixture title" };
});

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv,
  });

let session;
let fixture;
let phase = "setup";
try {
  session = await launchDesktop({
    modelPort: model.port,
    name: "w170 t3 community requests",
    watchdogMs: 1_200_000,
    launchTimeoutMs: 240_000,
    setting: {
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      voiceInputEnabled: false,
      voiceWakeWordEnabled: false,
      globalDictationShortcutEnabled: false,
      themePreference: "orvlet-light",
    },
    beforeLaunch: async (created) => {
      await writeFile(join(created.workspace, ".gitignore"), "debug.log\ndist/\n.env\n");
      await writeFile(join(created.workspace, "README.md"), "Visible project readme.\n");
      await mkdir(join(created.workspace, "src"), { recursive: true });
      await writeFile(join(created.workspace, "src/main.ts"), "export const answer = 42;\n");
      await writeFile(join(created.workspace, "debug.log"), "ignored debug output\n");
      await mkdir(join(created.workspace, "dist"), { recursive: true });
      await writeFile(join(created.workspace, "dist/app.js"), "console.log('ignored dist');\n");
      git(created.workspace, "init", "-q", "-b", "main");
      git(created.workspace, "add", "-A");
      git(created.workspace, "commit", "-q", "-m", "initial");
    },
  });
  fixture = session.fixture;
  const { page } = session;
  const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) });
  const settingsPath = join(fixture.home, ".orvlet/v2/setting.json");
  const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
  const appearance = async () => (await settings()).appearancePreferences ?? {};
  const savedAppearance = async () => (await appearance()).assistantFontSize;

  const acceptTrust = async () => {
    const prompt = page.getByTestId("folder-trust-prompt");
    if (await prompt.waitFor({ timeout: 8_000 }).then(() => true, () => false)) {
      await page.getByTestId("folder-trust-accept").click();
    }
  };
  await acceptTrust();

  const composer = () => page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  const send = async (text, answer) => {
    const input = composer();
    await input.waitFor({ timeout: 120_000 });
    await input.fill(text);
    await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
    await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 120_000 });
  };
  const reply = (text) =>
    page.locator('[data-assistant-reply="true"]').filter({ hasText: text }).first();
  const replySize = async (text) =>
    (await reply(text).evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))) || 0;

  await send("First question", "Reply alpha: the first answer.");
  await send("Second question", "Reply beta: the second answer.");
  await acceptTrust();

  const alpha14 = await replySize("Reply alpha");
  const beta14 = await replySize("Reply beta");
  report.measurements.replySizeDefault = { alpha: alpha14, beta: beta14 };
  assert.equal(alpha14, 14, "assistant replies use the interface size by default");
  assert.equal(beta14, 14, "both replies use the interface size by default");
  await shot("01-two-replies-14px");
  check("Two assistant replies render at the 14 px interface size before any override", {
    alpha: alpha14,
    beta: beta14,
  });

  const dock = () => page.locator("[data-v4-composer-dock-content]").first();
  const dockWidth = async () => (await dock().boundingBox())?.width ?? 0;
  const messageColumn = () => page.locator("[data-v4-timeline-content-column]").first();
  const messageWidth = async () => (await messageColumn().boundingBox())?.width ?? 0;
  const composerWidth = async () =>
    (await page.getByTestId("v4-composer-input").filter({ visible: true }).first().boundingBox())
      ?.width ?? 0;
  const composerWidthBefore = await dockWidth();
  const messageWidthBefore = await messageWidth();
  report.measurements.composerBefore = {
    dock: composerWidthBefore,
    input: await composerWidth(),
    message: messageWidthBefore,
  };
  assert.ok(composerWidthBefore > 0, "the composer dock is visible");

  // Grouped and flat sidebar sections use different row attributes (spec: both 28 px → 24 px).
  const sidebarRow = () => page.locator("[data-grouped-task-key], [data-task-item-key]").filter({ visible: true }).first();
  const rowHeight = async () => (await sidebarRow().boundingBox())?.height ?? 0;
  const rowHeightBefore = await rowHeight();
  assert.ok(rowHeightBefore > 0, "a sidebar task row is visible");

  const openAppearance = async () => {
    await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
    await page.getByRole("button", { name: "Appearance", exact: true }).first().click();
    await page.getByTestId("settings-appearance-assistant-font-size").waitFor({ timeout: 60_000 });
  };
  const closeSettings = async () => {
    await page.getByTestId("settings-back-button").click();
    await until(async () => (await page.getByTestId("settings-back-button").count()) === 0, "settings closes");
  };

  await openAppearance();
  const slider = page.getByTestId("settings-appearance-assistant-font-size");
  await slider.focus();
  await slider.press("End");
  await delay(400);
  if ((await savedAppearance()) !== 20) {
    // Some platforms ignore End on a focused range; drive the same input/change events the control uses.
    await slider.evaluate((element) => {
      const input = element;
      input.value = "20";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  await until(async () => (await savedAppearance()) === 20, "the reply size is stored");
  await closeSettings();
  const alpha20 = await replySize("Reply alpha");
  const beta20 = await replySize("Reply beta");
  report.measurements.replySizeLarge = { alpha: alpha20, beta: beta20, stored: await savedAppearance() };
  assert.equal(alpha20, 20, "the first open reply grows live");
  assert.equal(beta20, 20, "the second open reply grows live");
  await shot("02-two-replies-20px");
  check("Setting the reply size to 20 px grows both open assistant replies live and stores the choice", {
    alpha: alpha20,
    beta: beta20,
  });

  await openAppearance();
  await page.getByTestId("settings-appearance-full-width-composer").click();
  await page.getByTestId("settings-appearance-compact-sidebar-rows").click();
  await until(
    async () =>
      (await appearance()).fullWidthComposer === true &&
      (await appearance()).compactSidebarRows === true,
    "the composer width and row density are stored",
  );
  await closeSettings();

  const composerWidthAfter = await dockWidth();
  const messageWidthAfter = await messageWidth();
  const inputWidthAfter = await composerWidth();
  const rowHeightAfter = await rowHeight();
  report.measurements.composerAfter = {
    dock: composerWidthAfter,
    input: inputWidthAfter,
    message: messageWidthAfter,
  };
  report.measurements.sidebarRow = { before: rowHeightBefore, after: rowHeightAfter };
  assert.ok(
    composerWidthAfter > composerWidthBefore + 24,
    `the composer dock grew (${composerWidthBefore} -> ${composerWidthAfter})`,
  );
  assert.ok(
    inputWidthAfter > report.measurements.composerBefore.input + 12,
    "the composer input and its toolbar use the wider dock",
  );
  assert.ok(
    Math.abs(messageWidthAfter - messageWidthBefore) <= 1,
    `the message column keeps its transcript width (${messageWidthBefore} -> ${messageWidthAfter})`,
  );
  assert.ok(
    rowHeightAfter < rowHeightBefore - 2,
    `sidebar rows are shorter (${rowHeightBefore} -> ${rowHeightAfter})`,
  );
  const rowText = (await sidebarRow().innerText()).replace(/\s+/gu, " ").trim();
  assert.ok(rowText.length > 0, "the compact row still shows its title and state");
  report.measurements.sidebarRow.text = rowText;
  await shot("03-full-width-compact");
  check(
    "Full-width composer uses the pane width while the message column stays put; compact rows are shorter and keep their label",
  );

  // Files panel: ignored paths stay hidden by default, then the panel toggle reveals them.
  // The closed panel stays mounted, slid off-canvas with inert (WorkspaceSidebar), so
  // Playwright still calls it visible; only the inert ancestor tells the truth. The @
  // picker's Escape closes the panel, which is why the second open must re-check this way.
  const filesPanelOpen = async () => {
    const panel = page.getByTestId("workspace-file-tree-panel");
    if ((await panel.count()) === 0) return false;
    return panel
      .evaluate((element) => {
        for (let node = element; node; node = node.parentElement) if (node.inert) return false;
        return element.getClientRects().length > 0;
      })
      .catch(() => false);
  };
  const openFiles = async () => {
    if (await filesPanelOpen()) return;
    await acceptTrust();
    const workspaceRow = page.locator('[data-testid^="workspace-item-"]').filter({ visible: true }).first();
    await workspaceRow.hover();
    await page.locator('[data-testid^="workspace-file-tree-button-"]').filter({ visible: true }).first().click();
    await page.getByTestId("workspace-file-tree-panel").waitFor({ timeout: 60_000 });
    await page
      .locator('[data-testid^="workspace-file-tree-row-"]')
      .filter({ hasText: "README.md" })
      .first()
      .waitFor({ timeout: 60_000 });
  };
  const treeRow = (name) =>
    page.locator('[data-testid^="workspace-file-tree-row-"]').filter({ hasText: name });

  const skipIgnored = process.env.ORVLET_W170_SKIP_IGNORED === "1";
  if (!skipIgnored) {
  await openFiles();
  // The Git check-ignore answer lands after the first directory render; wait for it to take effect.
  await until(async () => (await treeRow("debug.log").count()) === 0, "the ignored file hidden by default", 20_000);
  await until(async () => (await treeRow("dist").count()) === 0, "the ignored directory hidden by default", 20_000);
  assert.equal(await treeRow("debug.log").count(), 0, "the ignored file is hidden by default");
  assert.equal(await treeRow("dist").count(), 0, "the ignored directory is hidden by default");
  await shot("04-ignored-hidden");
  check("The Files tree hides ignored paths while the preference is off");

  const mentionHasIgnored = async () => {
    const input = composer();
    await input.click();
    await input.fill("");
    await input.pressSequentially("@debug", { delay: 45 });
    await delay(1_500);
    const count = await page.getByRole("option").filter({ hasText: "debug.log" }).count();
    await page.keyboard.press("Escape");
    await input.fill("");
    return count;
  };
  const mentionBefore = await mentionHasIgnored();
  assert.equal(mentionBefore, 0, "the @ picker does not offer the ignored file by default");

  const statusBefore = git(fixture.workspace, "status", "--porcelain");
  await openFiles();
  await page.getByTestId("workspace-file-tree-panel").getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show ignored files" }).click();
  await until(async () => (await treeRow("debug.log").count()) > 0, "the ignored file appears");
  await treeRow("debug.log").locator('[aria-label="Ignored"]').first().waitFor({ timeout: 20_000 });
  assert.ok((await treeRow("dist").count()) > 0, "the ignored directory appears too");
  await treeRow("dist").click();
  await until(
    async () => (await treeRow("app.js").count()) > 0,
    "the ignored directory expands to its file",
  );
  await until(async () => (await appearance()).showIgnoredFiles === true, "the reveal choice is stored");
  await shot("05-ignored-shown");
  check("The Files panel toggle reveals the ignored file and directory, marked Ignored");

  const mentionAfter = await mentionHasIgnored();
  assert.equal(mentionAfter, 1, "the @ picker offers the ignored file after the toggle");
  const statusAfter = git(fixture.workspace, "status", "--porcelain");
  assert.equal(statusAfter, statusBefore, "Git status output is unchanged by the reveal");
  report.measurements.gitStatus = { before: statusBefore, after: statusAfter };
  check("The @ picker reveals the ignored file and Git status stays byte-identical");
  }

  const storedBeforeRestart = await appearance();
  assert.equal(storedBeforeRestart.assistantFontSize, 20);
  assert.equal(storedBeforeRestart.fullWidthComposer, true);
  assert.equal(storedBeforeRestart.compactSidebarRows, true);
  if (!skipIgnored) assert.equal(storedBeforeRestart.showIgnoredFiles, true);
  await save();

  // Relaunch on the same home and profile: no settings screen is opened before measuring.
  phase = "relaunch";
  await session.close();
  session = await launchDesktop({
    modelPort: model.port,
    name: "w170 t3 community requests relaunch",
    watchdogMs: 1_200_000,
    launchTimeoutMs: 240_000,
    reuseFixture: fixture,
  });
  const page2 = session.page;
  const shot2 = (name) => page2.screenshot({ path: join(output, `${name}.png`) });
  const composer2 = () => page2.getByTestId("v4-composer-input").filter({ visible: true }).first();
  const reply2 = (text) =>
    page2.locator('[data-assistant-reply="true"]').filter({ hasText: text }).first();
  await composer2().waitFor({ timeout: 240_000 });
  // The last task normally restores; select the first row if the start screen is shown instead.
  // Poll: the start-screen composer renders before the sidebar task list loads.
  await until(
    async () => {
      if ((await page2.locator('[data-assistant-reply="true"]').count()) > 0) return true;
      const firstRow = page2.locator("[data-grouped-task-key], [data-task-item-key]").filter({ visible: true }).first();
      if (await firstRow.count()) {
        await firstRow.click();
        return true;
      }
      return false;
    },
    "the last task restores or its sidebar row can be selected",
    120_000,
  );
  await reply2("Reply alpha").waitFor({ timeout: 90_000 });
  const alphaRestart = await reply2("Reply alpha").evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).fontSize),
  );
  const betaRestart = await reply2("Reply beta").evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).fontSize),
  );
  const dockRestart = await page2.locator("[data-v4-composer-dock-content]").first().boundingBox();
  const messageRestart = await page2.locator("[data-v4-timeline-content-column]").first().boundingBox();
  const rowRestart = await page2
    .locator("[data-grouped-task-key], [data-task-item-key]")
    .filter({ visible: true })
    .first()
    .boundingBox();
  report.measurements.afterRestart = {
    alpha: alphaRestart,
    beta: betaRestart,
    dock: dockRestart?.width,
    message: messageRestart?.width,
    row: rowRestart?.height,
  };
  assert.equal(alphaRestart, 20, "the reply size survives the restart");
  assert.equal(betaRestart, 20, "both replies keep the chosen size");
  assert.ok(
    (dockRestart?.width ?? 0) > (messageRestart?.width ?? 0) + 24,
    "the full-width composer survives the restart",
  );
  assert.ok(
    (rowRestart?.height ?? 99) < rowHeightBefore - 2,
    "compact rows survive the restart",
  );
  await shot2("06-after-restart");

  if (!skipIgnored) {
    const workspaceRow2 = page2.locator('[data-testid^="workspace-item-"]').filter({ visible: true }).first();
    await workspaceRow2.hover();
    await page2.locator('[data-testid^="workspace-file-tree-button-"]').filter({ visible: true }).first().click();
    await page2.getByTestId("workspace-file-tree-panel").waitFor({ timeout: 60_000 });
    const treeRow2 = (name) =>
      page2.locator('[data-testid^="workspace-file-tree-row-"]').filter({ hasText: name });
    await until(async () => (await treeRow2("debug.log").count()) > 0, "the ignored file is still revealed");
    await page2.getByTestId("workspace-file-tree-panel").getByRole("button", { name: "Back to tasks" }).click();
    await shot2("07-after-restart-ignored");
    check("All four choices survive a relaunch on the same home", report.measurements.afterRestart);
  } else {
    check("The reply size, full-width composer and compact rows survive a relaunch on the same home", report.measurements.afterRestart);
  }

  // Reset returns the replies to the interface size and removes the stored override.
  await page2.getByTestId("task-settings-button").filter({ visible: true }).first().click();
  await page2.getByRole("button", { name: "Appearance", exact: true }).first().click();
  await page2.getByTestId("settings-appearance-assistant-font-size-reset").click();
  await until(async () => (await savedAppearance()) === undefined, "the reply size override is removed");
  await page2.getByTestId("settings-back-button").click();
  await until(
    async () => (await page2.getByTestId("settings-back-button").count()) === 0,
    "settings closes after reset",
  );
  const alphaReset = await reply2("Reply alpha").evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).fontSize),
  );
  const betaReset = await reply2("Reply beta").evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).fontSize),
  );
  report.measurements.afterReset = { alpha: alphaReset, beta: betaReset };
  assert.equal(alphaReset, 14, "Reset returns the first reply to the interface size");
  assert.equal(betaReset, 14, "Reset returns the second reply to the interface size");
  await shot2("08-reset-14px");
  check("Reset removes the override and both replies return to the interface size");

  report.passed = true;
  await save();
} catch (error) {
  report.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
  report.phase = phase;
  if (session?.page) {
    await session.page.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
    report.ui = await session.page.locator("body").innerText().catch(() => "unavailable");
  }
  await save();
  throw error;
} finally {
  if (session) await session.close().catch(() => undefined);
  model.close();
  await save();
}
console.log(report.passed ? "PASS" : "FAIL", JSON.stringify(report.measurements, null, 1).slice(0, 2_000));
if (!report.passed) process.exitCode = 1;
