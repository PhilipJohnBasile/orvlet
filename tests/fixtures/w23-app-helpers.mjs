// Shared launcher and small UI steps for lane w23 real-app runs against the installed app.
// Disposable HOME/profile, mock keychain, loopback scripted model; nothing leaves 127.0.0.1.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

export const EXECUTABLE = process.env.ORVLET_PACKAGED_EXECUTABLE;

export function outputDir(row) {
  return process.env.ORVLET_FIXTURE_OUTPUT || join(tmpdir(), "orvlet-w23", `row${row}`);
}

/** Scripted OpenAI-compatible model: replies are keyed by the user's last message so rows can tell turns apart. */
export function replyModel(replies, titles = {}, delays = {}) {
  return startScriptedModel((text, body, offersTools) => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const user = [...messages].reverse().find((m) => m.role === "user")?.content;
    const prompt = typeof user === "string" ? user : JSON.stringify(user ?? "");
    if (!offersTools) {
      const title = Object.entries(titles).find(([needle]) => prompt.includes(needle))?.[1];
      return { text: title ?? prompt.replace(/\s+/gu, " ").slice(0, 60) };
    }
    const entry = Object.entries(replies).find(([needle]) => prompt.includes(needle));
    const delayMs = Object.entries(delays).find(([needle]) => prompt.includes(needle))?.[1];
    const step = { text: entry ? entry[1] : "Done." };
    if (!delayMs) return step;
    return new Promise((resolve) => setTimeout(() => resolve(step), delayMs));
  });
}

export async function launch(row, options = {}) {
  const dir = outputDir(row);
  await mkdir(dir, { recursive: true });
  const model = options.model ?? (await replyModel(options.replies ?? {}, options.titles));
  const setting = { ...options.setting };
  const s = await launchDesktop({
    modelPort: model.port,
    executablePath: EXECUTABLE,
    name: `w23-row${row}`,
    workspaces: options.workspaces,
    reuseFixture: options.fixture,
    setting,
    ...(options.modelProperties ? { modelProperties: options.modelProperties } : {}),
    beforeLaunch: options.beforeLaunch,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ...options.extraEnv },
    omitEnv: ["SSH_AUTH_SOCK"],
    watchdogMs: options.watchdogMs ?? 600_000,
    launchTimeoutMs: 120_000,
  });
  return { ...s, dir, model };
}

export async function send(page, text, scope = page) {
  const composer = scope.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await composer.click();
  await composer.fill(text);
  const sendButton = scope.getByTestId("v4-composer-send").filter({ visible: true }).first();
  await sendButton.click();
}

export async function sendAndWait(page, text, reply, timeout = 90_000, scope = page) {
  await send(page, text, scope);
  await scope.getByText(reply, { exact: false }).filter({ visible: true }).first().waitFor({ timeout });
  // The turn's own status line settles after the streamed text.
  await page.waitForFunction(
    () => !document.querySelector('[data-turn-running="true"]'),
    undefined,
    { timeout },
  ).catch(() => {});
}

export async function setMode(page, modeId) {
  await page.getByTestId("chat-mode-select-trigger").filter({ visible: true }).first().click();
  await page.getByTestId(`chat-mode-select-item-${modeId}`).click();
}

export async function modeLabel(page) {
  return page.getByTestId("chat-mode-select-trigger").filter({ visible: true }).first().getAttribute("aria-label");
}

export async function newTask(page) {
  await page.getByTestId("task-new-button").filter({ visible: true }).first().click();
  await page.getByTestId("v4-composer-input").filter({ visible: true }).first().waitFor({ timeout: 30_000 });
}

export async function recentMode(page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((entry) => entry.startsWith("orvlet-model-selection-recent-v1:"));
    if (!key) return null;
    try {
      const record = JSON.parse(localStorage.getItem(key));
      return { key, mode: record?.mode ?? null, record };
    } catch {
      return { key, raw: localStorage.getItem(key) };
    }
  });
}

export async function writeReport(dir, name, report) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), JSON.stringify(report, null, 2));
}
