// Real desktop acceptance for the English-only interface audit (row 459): a profile saved with the
// legacy Chinese UI preference opens in English without losing other settings, and a Chinese prompt
// and a Chinese file reach the model byte for byte (nothing is translated). Isolated HOME, mock
// keychain, scripted loopback model. Non-English sample text is built from code points so this
// source file stays English (scripts/check-english-source.mjs).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const cp = (...points) => String.fromCodePoint(...points);
const ZH_RENAME = cp(35831, 25226) + " parse " + cp(20989, 25968, 25913, 21517, 20026) + " " + cp(35299, 26512);
const ZH_HEADING = "# " + cp(35828, 26126);
const ZH_LINE = cp(36825, 26159, 19968, 20010, 27979, 35797, 25991, 20214, 12290);
const JA_TEXT = cp(26085, 26412, 35486, 12486, 12461, 12473, 12488);
const KO_TEXT = cp(54620, 44397, 50612);
const ZH_REPLY = cp(24050, 35835, 21462, 12290);
const FILE_NAME = cp(35828, 26126) + ".md";
// Mixed scripts plus a BOM-like zero width no-break space and a zero width space.
const PROMPT = `${ZH_RENAME} ✓ — Ünïcödé ﻿zero-width​ test`;
const FILE_TEXT = `${ZH_HEADING}\n${ZH_LINE}\r\nGrüße, ${JA_TEXT}, ${KO_TEXT}.\n`;
const HAN = /\p{Script=Han}/u;

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-english-ui-")));
const report = { base, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(repo);
await writeFile(join(repo, FILE_NAME), FILE_TEXT);
const model = await startScriptedModel((text, _body, offersTools) => {
  if (!offersTools) return undefined;
  if (text.includes(ZH_LINE)) return { text: ZH_REPLY };
  return { toolCall: { id: "read-1", name: "Read", arguments: { file_path: join(repo, FILE_NAME) } } };
});
const s = await launchDesktop({
  modelPort: model.port,
  workspaces: [repo],
  name: "english-ui",
  setting: { locale: "zh-CN", localePreference: "zh-CN", terminalInheritSystemProfile: false },
});
const { page } = s;
try {
  report.step = "english ui";
  const placeholder = await page.getByTestId("v4-composer-input").getAttribute("aria-placeholder");
  assert.match(placeholder ?? "", /^Ask Orvlet anything/u, "composer copy is English");
  await page.getByTestId("task-settings-button").click();
  const settingsText = await page.locator("body").innerText();
  assert.ok(!HAN.test(settingsText), "no Han text in the Settings window");
  await page.screenshot({ path: join(base, "settings.png") });
  await page.getByTestId("settings-back-button").click();
  const saved = JSON.parse(await readFile(join(s.home, ".orvlet/v2/setting.json"), "utf8"));
  report.savedLocale = { locale: saved.locale, localePreference: saved.localePreference, terminalInheritSystemProfile: saved.terminalInheritSystemProfile };
  assert.equal(saved.terminalInheritSystemProfile, false, "an unrelated setting survives the language normalization");
  assert.deepEqual(saved.recentProjects, [repo], "recent projects survive");
  report.checks.push("459: a profile saved with the legacy zh-CN preference opened with English copy (composer and Settings have no Han text) and kept unrelated settings");

  report.step = "prompt bytes";
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.insertText(PROMPT);
  await page.keyboard.press("Enter");
  let first;
  for (let i = 0; i < 120 && !first; i++) {
    first = model.requests.find((r) => r.offersTools);
    if (!first) await delay(250);
  }
  assert.ok(first, "the turn reached the model");
  const userText = JSON.stringify(JSON.parse(first.text).filter((m) => m.role === "user"));
  assert.ok(userText.includes(JSON.stringify(PROMPT).slice(1, -1)), "the prompt reached the model byte for byte");
  report.checks.push("459: a Chinese prompt with mixed scripts and invisible characters reached the model unchanged");

  report.step = "file bytes";
  let second;
  for (let i = 0; i < 120 && !second; i++) {
    second = model.requests.find((r) => r.offersTools && r.text.includes(ZH_LINE));
    if (!second) await delay(250);
  }
  assert.ok(second, "the Read result reached the model");
  for (const fragment of [ZH_HEADING, ZH_LINE, `Grüße, ${JA_TEXT}, ${KO_TEXT}.`]) assert.ok(second.text.includes(fragment), "file text kept");
  assert.equal(await readFile(join(repo, FILE_NAME), "utf8"), FILE_TEXT, "the file on disk is unchanged");
  await page.getByText(ZH_REPLY).first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(base, "conversation.png") });
  report.checks.push("459: a Chinese Markdown file read by the agent reached the model with its text intact; the model's Chinese reply is shown as written");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
