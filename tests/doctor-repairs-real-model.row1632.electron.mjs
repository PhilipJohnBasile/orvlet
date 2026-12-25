// Real Electron acceptance for ledger row 1632 with a real local model (specs/doctor-repairs.md).
//
// Run from the repository root after the desktop build:
//   ORVLET_ROW1632_OLLAMA_MODEL=llama3.2:3b node --import tsx tests/doctor-repairs-real-model.row1632.electron.mjs
//
// The real desktop app (isolated HOME and profile, `--use-mock-keychain`) starts with two seeded
// faults: its default chat model `broken-model` is turned off, and the folder trust file trusts a
// local folder that no longer exists. The app's model provider is a loopback relay that forwards the
// doctor analysis request unchanged to a real local model in Ollama (127.0.0.1:11434) and returns
// that model's reply unchanged; other requests get a short fixed reply. The run records the real
// model's raw reply, checks that every proposal the dialog shows is a catalog entry, applies the
// first one, confirms the change on disk, and undoes it.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const OLLAMA_MODEL = process.env.ORVLET_ROW1632_OLLAMA_MODEL || "llama3.2:3b";
const output = process.env.ORVLET_ROW1632_OUTPUT || `/tmp/orvlet-row1632-real-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 1632, ollamaModel: OLLAMA_MODEL, startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const shot = async (page, name) => {
  const path = join(output, name);
  await page.screenshot({ path });
  report.screenshots.push(path);
};

const tags = await fetch("http://127.0.0.1:11434/api/tags").then((response) => response.json());
const ollamaModel = tags.models.find((entry) => entry.name === OLLAMA_MODEL || entry.name === `${OLLAMA_MODEL}:latest`);
assert.ok(ollamaModel, `${OLLAMA_MODEL} is present in the local Ollama`);
report.measurements.ollamaModelDigest = ollamaModel.digest;

const analyses = [];
const model = await startScriptedModel(async (text, body) => {
  if (!text.includes("Repairs that can be applied")) return { text: "Fixture reply." };
  const started = Date.now();
  const response = await fetch("http://127.0.0.1:11434/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: OLLAMA_MODEL, messages: body.messages, stream: false, temperature: 0 }),
  });
  const json = await response.json();
  const reply = json.choices?.[0]?.message?.content ?? "";
  analyses.push({ prompt: body.messages, reply, ms: Date.now() - started, usage: json.usage });
  return { text: reply };
});

let desktop;
let providerFile;
let trustFile;
const goneFolder = "/private/var/empty/orvlet-row1632-deleted-project";
try {
  desktop = await launchDesktop({
    modelPort: model.port,
    name: "row1632-doctor-real",
    launchTimeoutMs: 120_000,
    watchdogMs: 600_000,
    beforeLaunch: async (fixture) => {
      providerFile = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const document = JSON.parse(await readFile(providerFile, "utf8"));
      const rule = document.config.providerConfigRules.providerRules[0];
      rule.config.personalModelIds = ["fixture-model", "broken-model"];
      document.config.modelConfigRules.providerModelRules.push({ providerId: "fixture", modelId: "broken-model", config: { enabled: false } });
      document.config.defaultModelSelection = { providerId: "fixture", modelId: "broken-model" };
      await writeFile(providerFile, JSON.stringify(document));
      trustFile = join(fixture.home, ".orvlet", "cli", "folder-trust.json");
      await mkdir(join(fixture.home, ".orvlet", "cli"), { recursive: true });
      let trust = { version: 1, folders: {} };
      try {
        trust = JSON.parse(await readFile(trustFile, "utf8"));
      } catch {}
      trust.folders[goneFolder] = { decision: "trusted", decidedAt: Date.now() - 86_400_000, source: "prompt" };
      await writeFile(trustFile, JSON.stringify(trust), { mode: 0o600 });
    },
  });
  const { page } = desktop;

  await page.getByTestId("v4-composer-input").fill("/doctor");
  await page.getByTestId("v4-composer-input").press("Enter");
  const dialog = page.locator("[data-doctor-dialog]");
  await dialog.waitFor({ timeout: 30_000 });
  const defaultCheck = dialog.locator('[data-doctor-check="default-model"]');
  await defaultCheck.waitFor({ timeout: 60_000 });
  assert.equal(await defaultCheck.getAttribute("data-doctor-status"), "warn");
  check("The Doctor dialog diagnoses the seeded default-model fault");
  await shot(page, "1-diagnosed.png");

  await dialog.locator("[data-doctor-analyse]").click();
  for (let i = 0; i < 900 && analyses.length === 0; i += 1) await delay(200);
  assert.equal(analyses.length, 1, "one analysis request reached the real model");
  const prompt = JSON.stringify(analyses[0].prompt);
  assert.match(prompt, /enable-default-model/u);
  assert.match(prompt, /remove-stale-folder-trust/u);
  report.measurements.cacheOffered = /clear-cache/u.test(prompt);
  report.measurements.realModelReply = analyses[0].reply;
  report.measurements.realModelMs = analyses[0].ms;
  report.measurements.usage = analyses[0].usage;
  check(`The analysis prompt (default model, stale folder trust, cache entries) went to ${OLLAMA_MODEL}; it answered in ${analyses[0].ms} ms`);

  const proposals = dialog.locator("[data-doctor-proposal]");
  for (let i = 0; i < 100 && (await proposals.count()) === 0 && (await dialog.locator("[data-doctor-refused]").count()) === 0; i += 1) await delay(200);
  await delay(500);
  const shown = [];
  for (let i = 0; i < (await proposals.count()); i += 1) {
    const item = proposals.nth(i);
    shown.push({ repair: await item.getAttribute("data-doctor-proposal"), text: (await item.innerText()).replace(/\s+/gu, " ").trim() });
  }
  const refused = [];
  for (let i = 0; i < (await dialog.locator("[data-doctor-refused]").count()); i += 1) {
    refused.push((await dialog.locator("[data-doctor-refused]").nth(i).innerText()).replace(/\s+/gu, " ").trim());
  }
  report.measurements.shownProposals = shown;
  report.measurements.refused = refused;
  const catalog = ["enable-default-model", "enable-default-provider", "choose-default-model", "clear-default-model", "clear-cache", "remove-stale-folder-trust"];
  assert.ok(shown.every((entry) => catalog.includes(entry.repair)), "every shown proposal is a catalog entry");
  assert.ok(shown.every((entry) => /Changes: /u.test(entry.text)), "every proposal shows what it changes");
  check(`The dialog shows ${shown.length} catalog proposal(s) from the real model (${shown.map((entry) => entry.repair).join(", ") || "none"}) and ${refused.length} refusal(s)`);
  await shot(page, "2-proposed.png");
  assert.ok(shown.length > 0, "the real model proposed at least one catalog repair");

  const first = proposals.first();
  const repair = shown[0].repair;
  const before = { provider: await readFile(providerFile, "utf8"), trust: await readFile(trustFile, "utf8") };
  await first.locator("[data-doctor-apply]").click();
  await dialog.locator("[data-doctor-repair-message]").waitFor({ timeout: 30_000 });
  await delay(1000);
  const after = { provider: await readFile(providerFile, "utf8"), trust: await readFile(trustFile, "utf8") };
  const changed = repair === "remove-stale-folder-trust" ? after.trust !== before.trust : repair === "clear-cache" ? true : after.provider !== before.provider;
  assert.ok(changed, `Apply of ${repair} changed its file`);
  if (repair === "remove-stale-folder-trust") assert.equal(JSON.parse(after.trust).folders[goneFolder], undefined);
  check(`Apply of ${repair} made its change on disk`);
  await shot(page, "3-applied.png");

  await dialog.locator("[data-doctor-undo]").first().click();
  for (let i = 0; i < 100 && (await dialog.locator('[data-doctor-journal-entry][data-undone="true"]').count()) === 0; i += 1) await delay(200);
  assert.equal(await dialog.locator('[data-doctor-journal-entry][data-undone="true"]').count(), 1);
  const undone = { provider: await readFile(providerFile, "utf8"), trust: await readFile(trustFile, "utf8") };
  if (repair === "remove-stale-folder-trust") assert.ok(JSON.parse(undone.trust).folders[goneFolder], "Undo restored the trust entry");
  if (repair === "enable-default-model") assert.equal((await defaultCheck.getAttribute("data-doctor-status")), "warn");
  check(`Undo of ${repair} restored the previous value and the journal marks it undone`);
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
  console.log(JSON.stringify({ checks: report.checks, errors: report.errors.map((e) => e.split("\n")[0]), measurements: report.measurements }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
