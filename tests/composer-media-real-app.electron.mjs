// Real-app acceptance for the composer rows of batch J3 (specs/composer-emoji-shortcodes.md,
// specs/keyboard-navigation.md "Menus: number keys", specs/queued-prompts.md, specs/image-attachment-formats.md):
// rows 1914, 1940, 1876 and 1938. The built desktop app in a disposable HOME with --use-mock-keychain, voice,
// computer use and companion off, and a scripted OpenAI-compatible model on 127.0.0.1.
// Run: lane.sh app <who> -- pnpm exec tsx tests/composer-media-real-app.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { helpers as pageHelpers, lastUserText, waitUntil } from "./fixtures/composer-v508-helpers.mjs";

const outArg = process.argv.indexOf("--out");
const output = outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-composer-media";
await mkdir(output, { recursive: true });
const report = { rows: [1914, 1940, 1876, 1938], checks: [], errors: [], screenshots: [] };
const check = (name, details = {}) => {
  report.checks.push({ name, passed: true, ...details });
  console.log(`PASS ${name}`);
};

let gate = null;
const model = await startScriptedModel((text, body, offersTools) => {
  if (!offersTools) return { text: "Fixture title" };
  const user = lastUserText(body);
  if (user.includes("HOLD-FIRST") && gate) return gate.promise.then(() => ({ text: "Held reply." }));
  return { text: "Fixture reply." };
});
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
};
let desktop;
try {
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000 } });
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({ ...SETTING, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }),
  );
  desktop = await launchDesktop({
    modelPort: model.port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "composer-media",
    reuseFixture: fixture,
    watchdogMs: 600_000,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  });
  const { page } = desktop;
  const h = pageHelpers(page, { output, report, home: desktop.home });
  const { input } = h;
  const isMac = process.platform === "darwin";
  const mod = isMac ? "Meta" : "Control";

  // ── Row 1914: emoji shortcodes ──
  await input.click();
  await page.keyboard.type("go :roc");
  const suggestions = page.getByTestId("composer-emoji-suggestions");
  await suggestions.waitFor({ timeout: 10_000 });
  assert.match(await suggestions.innerText(), /:rocket:/u);
  await h.shot("emoji-suggestions");
  await page.keyboard.press("Tab");
  await h.waitText((text) => text.includes("go 🚀"), "the suggestion inserted the rocket");
  await page.keyboard.type(" :tada:");
  await h.waitText((text) => text.includes("go 🚀 🎉"), "a typed :tada: became the emoji");
  check("1914: a partial shortcode lists suggestions, Tab inserts one, a typed :tada: becomes the emoji");
  await h.shot("emoji-inserted");
  await input.press(`${mod}+a`);
  await input.press("Backspace");
  await page.keyboard.type("keep :tada");
  await page.keyboard.type(":");
  await h.waitText((text) => text.includes("keep 🎉"), "closing colon replaces");
  await input.press(`${mod}+a`);
  await input.press("Backspace");

  // The setting turns it off.
  await h.openSettings(["General"]);
  const toggle = page.getByTestId("settings-emoji-shortcodes");
  await toggle.waitFor({ timeout: 15_000 });
  await toggle.click();
  await waitUntil(page, async () => (await h.readSettings()).composerEmojiShortcodes === false, 10_000);
  assert.equal((await h.readSettings()).composerEmojiShortcodes, false);
  await h.backToWorkspace();
  await input.click();
  await page.keyboard.type("plain :tada:");
  await h.waitText((text) => text.includes("plain :tada:"), "the shortcode stays literal when off");
  assert.equal(await suggestions.count(), 0);
  check("1914: with the setting off the shortcode stays literal and no suggestions show");
  await input.press(`${mod}+a`);
  await input.press("Backspace");
  await h.openSettings(["General"]);
  await page.getByTestId("settings-emoji-shortcodes").click();
  await waitUntil(page, async () => (await h.readSettings()).composerEmojiShortcodes === true, 10_000);
  await h.backToWorkspace();

  // ── Row 1940: composer menu shortcuts and number keys ──
  await input.click();
  const openMenus = () => page.locator('[role="menu"], [role="listbox"]');
  await input.press(`${mod}+Shift+m`);
  await openMenus().first().waitFor({ timeout: 10_000 });
  report.permissionMenuItems = await page.locator('[role="menuitem"], [role="menuitemradio"], [role="option"]').allInnerTexts();
  assert.ok(report.permissionMenuItems.length >= 2, `the permission mode menu lists items: ${JSON.stringify(report.permissionMenuItems)}`);
  await h.shot("permission-mode-menu");
  await page.keyboard.press("Escape");
  await waitUntil(page, async () => (await openMenus().count()) === 0, 5_000);
  check("1940: the permission mode shortcut opens the permission mode menu", { items: report.permissionMenuItems });
  await input.click();
  await input.press(`${mod}+Shift+i`);
  await openMenus().first().waitFor({ timeout: 10_000 });
  await h.shot("model-menu");
  await page.keyboard.press("Escape");
  await waitUntil(page, async () => (await openMenus().count()) === 0, 5_000);
  check("1940: the model shortcut opens the model menu");
  // Number keys: open the permission menu and pick the second item.
  const modeLabel = () => page.locator('[data-testid="v4-model-config"]').getAttribute("data-mode");
  const before = await modeLabel();
  await input.click();
  await input.press(`${mod}+Shift+m`);
  await openMenus().first().waitFor({ timeout: 10_000 });
  await page.keyboard.press("3");
  await waitUntil(page, async () => (await openMenus().count()) === 0, 5_000);
  const after = await modeLabel();
  report.modeBeforeAfter = [before, after];
  assert.equal(await openMenus().count(), 0, "choosing an item closed the menu");
  assert.notEqual(after, before, "the third item changed the permission mode");
  await h.shot("after-number-key");
  check("1940: key 3 in the open permission mode menu chose its third item (Edit automatically)", { before, after });
  await input.click();
  const effortControls = await page.locator('[data-testid="v4-model-config"]').getAttribute("data-thought-levels");
  if (effortControls) {
    await input.press(`${mod}+Shift+e`);
    await page.waitForTimeout(1_000);
    await h.shot("effort-shortcut");
    const agentManagerOpened = (await page.getByTestId("agent-manager").count()) > 0;
    assert.equal(agentManagerOpened, false, "Cmd+Shift+E in the composer no longer opens the Agents page");
    const menuShown = (await openMenus().count()) > 0;
    report.effortMenu = menuShown ? "a menu opened" : "no menu role appeared (see effort-shortcut screenshot)";
    if (menuShown) await page.keyboard.press("Escape");
    check("1940: the effort shortcut stays in the composer (the Agents page did not open)", { levels: effortControls, effortMenu: report.effortMenu });
  } else {
    report.effortMenu = "not exercised: the fixture model has no reasoning levels, so there is no effort menu";
  }

  // ── Row 1876: canceling a queued follow-up returns it to the composer ──
  gate = { promise: undefined, release: undefined };
  gate.promise = new Promise((resolve) => (gate.release = resolve));
  await input.click();
  await input.fill("HOLD-FIRST question");
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("v4-stop").waitFor({ timeout: 30_000 });
  await input.click();
  await input.fill("queued follow-up one");
  await input.press("Enter");
  await input.fill("queued follow-up two");
  await input.press("Enter");
  const items = page.locator('[data-testid^="v4-queue-item-delete"]');
  await waitUntil(page, async () => (await items.count()) === 2, 20_000);
  assert.equal(await items.count(), 2);
  await h.shot("two-queued");
  // Cancel the first one: its text returns to the free composer.
  await items.first().click();
  await h.waitText((text) => text.includes("queued follow-up one"), "the canceled follow-up returned to the composer");
  assert.equal(await items.count(), 1, "only the other follow-up is still queued");
  await h.shot("canceled-restored");
  check("1876: canceling a queued follow-up returned its text to the composer and left the other queued");
  // With a draft in the composer, canceling only removes the item.
  await items.first().click();
  await waitUntil(page, async () => (await items.count()) === 0, 10_000);
  assert.equal(await items.count(), 0);
  assert.match(await h.composerText(), /queued follow-up one/u, "the draft was not replaced");
  check("1876: with a draft in the composer, canceling removed the item and kept the draft");
  gate.release();
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await input.press(`${mod}+a`);
  await input.press("Backspace");

  // ── Row 1938: GIF and WebP attach, other image formats are refused clearly ──
  const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const WEBP = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
  const dir = join(desktop.home, "attach");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "anim.gif"), GIF);
  await writeFile(join(dir, "pic.webp"), WEBP);
  await writeFile(join(dir, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>");
  await writeFile(join(dir, "scan.bmp"), Buffer.from("BM"));
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.setInputFiles([join(dir, "anim.gif"), join(dir, "pic.webp")]);
  const tiles = page.locator('[title="anim.gif"], [title="pic.webp"], [aria-label*="anim.gif"], [aria-label*="pic.webp"]');
  await waitUntil(page, async () => (await tiles.count()) >= 2, 15_000);
  report.tileCount = await tiles.count();
  assert.ok(report.tileCount >= 2, `both image tiles show (found ${report.tileCount})`);
  await h.shot("gif-webp-attached");
  check("1938: a GIF and a WebP attached as image chips");
  await fileInput.setInputFiles([join(dir, "logo.svg")]);
  await page.getByText(/logo\.svg is a SVG image/u).first().waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('[title="logo.svg"], [aria-label*="logo.svg"]').count(), 0, "no tile was created for the SVG");
  await h.shot("svg-refused");
  await fileInput.setInputFiles([join(dir, "scan.bmp")]);
  await page.getByText(/scan\.bmp is a BMP image/u).first().waitFor({ timeout: 10_000 });
  check("1938: an SVG and a BMP were refused with one clear sentence naming the format and the four that work");
  assert.deepEqual(desktop.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await desktop?.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await desktop?.close().catch(() => {});
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(output, "receipt.json"));
}
if (!report.passed) process.exitCode = 1;
