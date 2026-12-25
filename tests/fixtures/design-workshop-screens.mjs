// Design workshop 2026-10-31 (docs/design/workshop-2026-10-31): real screenshots and a structural census of every
// Settings section from an isolated source build. Disposable profile, scripted loopback model, no owner data.
// Run: lane.sh app q1-app -- env ORVLET_FIXTURE_OUTPUT=<dir> node --import tsx tests/fixtures/design-workshop-screens.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";

process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
const shots = join(output, "screens");
await mkdir(shots, { recursive: true });
const model = await startFakeModel([{ text: ["Here is a short answer from the scripted model."] }]);
const fixture = await createAcpHome(model.port);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const ws = fixture.workspace;
await writeFile(join(ws, "README.md"), "# Workshop project\n");
const base = {
  chromiumHardwareAcceleration: false,
  computerUseEnabled: false,
  browserUseChromeEnabled: false,
  companionPetEnabled: false,
  voiceInputEnabled: false,
  themePreference: "orvlet-light",
  lastWorkspaceSession: [{ kind: "local", workspacePath: ws, workspacePurpose: "project" }],
  recentProjects: [ws],
};
const writeSettings = (extra) => writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({ ...base, ...extra }));
await writeSettings({ settingsSyncFirstRunPromptHandled: false });
const census = { sections: [], errors: [] };
let app;
let page;
const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`), timeout: 15_000 }).catch(() => undefined);
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet design workshop"));
  page.on("pageerror", (error) => census.errors.push(String(error.message)));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 960));
  await page.waitForTimeout(2500);
  await shot("00-first-launch");
  census.firstLaunchText = (await page.locator("body").innerText()).replace(/\s+/gu, " ").slice(0, 1_500);
  // Dismiss any first-run prompt by pressing Escape, then show the workspace.
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
  await shot("01-workspace-empty");
  const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  if (await composer.count()) {
    await composer.fill("What does this project do?");
    await composer.press("Escape");
    await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
    await page.getByText("Here is a short answer", { exact: false }).first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    await shot("02-workspace-conversation");
  }
  await page.keyboard.press("Meta+k");
  await page.waitForTimeout(800);
  await shot("03-command-palette");
  await page.keyboard.press("Escape");
  const modelButton = page.getByRole("button", { name: /fixture-model/iu }).filter({ visible: true }).first();
  if (await modelButton.count()) {
    await modelButton.click();
    await page.waitForTimeout(600);
    await shot("04-model-picker");
    await page.keyboard.press("Escape");
  }
  await page.getByTestId("task-settings-button").click();
  await page.waitForTimeout(1200);
  await shot("10-settings-landing");
  const nav = page.locator("nav button, [role=navigation] button").filter({ visible: true });
  const names = [];
  for (const handle of await nav.all()) {
    const label = (await handle.innerText().catch(() => "")).trim();
    if (label && !names.includes(label)) names.push(label);
  }
  census.navLabels = names;
  let index = 0;
  for (const label of names) {
    const button = page.getByRole("button", { name: label, exact: true }).filter({ visible: true }).first();
    if (!(await button.count())) continue;
    await button.click().catch(() => undefined);
    await page.waitForTimeout(900);
    const stats = await page.evaluate(() => {
      const main = document.querySelector("main") ?? document.body;
      const count = (selector) => main.querySelectorAll(selector).length;
      return {
        headings: [...main.querySelectorAll("h1,h2,h3")].map((node) => node.textContent?.trim()).filter(Boolean).slice(0, 12),
        switches: count('[role="switch"],input[type="checkbox"]'),
        inputs: count('input:not([type="checkbox"]),textarea'),
        selects: count('select,[role="combobox"]'),
        buttons: count("button"),
        height: main.scrollHeight,
      };
    });
    index += 1;
    census.sections.push({ label, ...stats });
    await shot(`20-settings-${String(index).padStart(2, "0")}-${label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "")}`);
  }
  await writeFile(join(output, "census.json"), JSON.stringify(census, null, 2));
  console.log(`[design-workshop-screens] sections=${census.sections.length}`);
} finally {
  await writeFile(join(output, "census.json"), JSON.stringify(census, null, 2)).catch(() => undefined);
  if (app) await quitDesktop(app).catch(() => undefined);
  await model.close().catch(() => undefined);
  await fixture.cleanup?.();
}
