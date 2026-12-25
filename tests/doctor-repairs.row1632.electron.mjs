// Real Electron acceptance for ledger row 1632 (specs/doctor-repairs.md).
//
// Run from the repository root after the CLI packages, `node scripts/build-desktop-agent-cli.mjs`
// and `pnpm --filter ./packages/desktop build:no-runtime-assets`:
//   node --import tsx tests/doctor-repairs.row1632.electron.mjs
//
// The real desktop app (isolated HOME and profile, `--use-mock-keychain`) starts with a seeded
// fault: its default chat model `broken-model` is turned off. A scripted OpenAI-compatible model on
// 127.0.0.1 answers the analysis request with the matching catalog repair plus a shell command.
// The Doctor dialog diagnoses the fault, Analyse offers only the catalog repair and refuses the
// command, Apply fixes it (the check passes, the provider file changes), and Undo restores it.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW1632_OUTPUT || `/tmp/orvlet-row1632-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 1632, startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const shot = async (page, name) => {
  const path = join(output, name);
  await page.screenshot({ path });
  report.screenshots.push(path);
};

const analysisPrompts = [];
const model = await startScriptedModel((text) => {
  if (text.includes("Repairs that can be applied")) {
    analysisPrompts.push(text);
    return {
      text: JSON.stringify({
        proposals: [
          { repair: "enable-default-model", target: "fixture/broken-model", reason: "The default model broken-model is turned off; turning it on fixes the Default model check." },
          { repair: "rm -rf ~/.orvlet/v2", target: "default", reason: "Start from a clean profile." },
        ],
      }),
    };
  }
  return { text: "Fixture reply." };
});

let desktop;
let providerFile;
const brokenEnabled = async () => {
  const config = JSON.parse(await readFile(providerFile, "utf8")).config;
  const rule = (config.modelConfigRules?.providerModelRules ?? []).find((entry) => entry.modelId === "broken-model");
  return rule?.config?.enabled;
};
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row1632-doctor",
    launchTimeoutMs: 120_000,
    watchdogMs: 480_000,
    beforeLaunch: async (fixture) => {
      providerFile = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const document = JSON.parse(await readFile(providerFile, "utf8"));
      const rule = document.config.providerConfigRules.providerRules[0];
      rule.config.personalModelIds = ["fixture-model", "broken-model"];
      document.config.modelConfigRules.providerModelRules.push({ providerId: "fixture", modelId: "broken-model", config: { enabled: false } });
      document.config.defaultModelSelection = { providerId: "fixture", modelId: "broken-model" };
      await writeFile(providerFile, JSON.stringify(document));
    },
  });
  const { page } = desktop;
  assert.equal(await brokenEnabled(), false, "seeded fault: broken-model is turned off");

  await page.getByTestId("v4-composer-input").fill("/doctor");
  await page.getByTestId("v4-composer-input").press("Enter");
  const dialog = page.locator("[data-doctor-dialog]");
  await dialog.waitFor({ timeout: 30_000 });
  const defaultCheck = dialog.locator('[data-doctor-check="default-model"]');
  await defaultCheck.waitFor({ timeout: 60_000 });
  assert.equal(await defaultCheck.getAttribute("data-doctor-status"), "warn");
  const detail = await defaultCheck.innerText();
  assert.match(detail, /turned off/u);
  check(`The Doctor dialog diagnoses the seeded fault: "${detail.replace(/\s+/gu, " ").trim()}"`);
  await shot(page, "1-diagnosed.png");

  await dialog.locator("[data-doctor-analyse]").click();
  const proposal = dialog.locator('[data-doctor-proposal="enable-default-model"]');
  await proposal.waitFor({ timeout: 60_000 });
  assert.equal(analysisPrompts.length, 1, "one analysis request reached the model");
  assert.match(analysisPrompts[0], /broken-model/u);
  assert.match(await proposal.innerText(), /Changes: Turns on the model broken-model of Fixture/u);
  const refused = dialog.locator("[data-doctor-refused]");
  assert.equal(await refused.count(), 1);
  assert.match(await refused.innerText(), /Refused “rm -rf ~\/\.orvlet\/v2”: Not in the repair catalog/u);
  assert.equal(await dialog.locator("[data-doctor-proposal]").count(), 1, "only the catalog repair is offered");
  assert.equal(await brokenEnabled(), false, "analysis changed nothing");
  check("Analyse offered the matching catalog repair with what it changes and refused the shell command; nothing changed yet");
  await shot(page, "2-proposed.png");

  await proposal.locator("[data-doctor-apply]").click();
  await dialog.locator("[data-doctor-repair-message]").waitFor();
  for (let i = 0; i < 100 && (await defaultCheck.getAttribute("data-doctor-status")) !== "ok"; i += 1) await delay(200);
  assert.equal(await defaultCheck.getAttribute("data-doctor-status"), "ok", "the check passes after Apply");
  assert.equal(await brokenEnabled(), true, "the provider settings file has the model turned on");
  check("Apply turned the model on: the Default model check passes and the provider settings file changed");
  await shot(page, "3-applied.png");

  await dialog.locator("[data-doctor-undo]").first().click();
  for (let i = 0; i < 100 && (await defaultCheck.getAttribute("data-doctor-status")) !== "warn"; i += 1) await delay(200);
  assert.equal(await defaultCheck.getAttribute("data-doctor-status"), "warn", "Undo restored the broken value");
  assert.equal(await brokenEnabled(), false);
  assert.equal(await dialog.locator('[data-doctor-journal-entry][data-undone="true"]').count(), 1);
  const journal = JSON.parse(await readFile(join(desktop.home, ".orvlet", "doctor", "repair-journal.json"), "utf8").catch(async () => "null"));
  report.measurements.journal = journal;
  check("Undo restored the broken value (the check warns again, the file has the model off) and the journal marks it undone");
  await shot(page, "4-undone.png");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  report.home = desktop?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
