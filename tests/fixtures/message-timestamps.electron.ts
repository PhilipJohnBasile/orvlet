import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
import { appSettingsPatchSchema, appSettingsSchema } from "../../packages/shared/src/validationAppSettings.js";
import { normalizeAppearancePreferences } from "../../packages/shared/src/appearance-preferences.js";
import { conversationRowSchema } from "../../packages/shared/src/orvlet-protocol-v4/rows.js";
import { SessionEventType, type SessionEvent } from "../../apps/orvlet-cli/packages/contracts/src/index.js";
import { ProductProjection } from "../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.js";
const directory = process.env.ORVLET_MESSAGE_TIMES_FIXTURE_DIR!;
const phase = process.env.ORVLET_MESSAGE_TIMES_PHASE!;
assert.ok(directory && directory.includes("orvlet-message-times-"));
assert.equal(process.env.ORVLET_DESKTOP_HOME_DIR, join(directory, "home"));
app.setPath("userData", join(directory, "chromium"));
const service = createSettingService();
let window: BrowserWindow;
let updates = 0;
const evaluate = (script: string) => window.webContents.executeJavaScript(script, true);
async function until(script: string, label: string) {
  const end = Date.now() + 20000;
  while (Date.now() < end) { if (await evaluate(script)) return; await delay(40); }
  throw new Error(`Timed out ${label}: ${await evaluate("document.body.innerText")}`);
}
function authorized(event: Electron.IpcMainInvokeEvent) {
  assert.equal(event.sender, window.webContents);
  assert.equal(event.senderFrame, window.webContents.mainFrame);
}
ipcMain.handle("message-times:get", async (event) => { authorized(event); return appSettingsSchema.parse(await service.get()); });
ipcMain.handle("message-times:update", async (event, patch) => {
  authorized(event);
  const parsed = appSettingsPatchSchema.parse(patch);
  assert.deepEqual(Object.keys(parsed), ["appearancePreferences"]);
  await service.update(parsed); updates++;
});
ipcMain.handle("message-times:rows", async (event) => {
  authorized(event);
  return JSON.parse(await readFile(join(directory, "rows.json"), "utf8")).map((row: unknown) => conversationRowSchema.parse(row));
});
async function select(label: string) {
  await evaluate(`document.querySelector('[aria-label="Message time format"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`Array.from(document.querySelectorAll('[role=option]')).some(e=>e.textContent.trim()===${JSON.stringify(label)})`, label);
  await evaluate(`Array.from(document.querySelectorAll('[role=option]')).find(e=>e.textContent.trim()===${JSON.stringify(label)}).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
}
async function main() {
  const start = new Date(2026, 8, 30, 23, 5).getTime();
  if (phase === "initial") {
    await service.update({ appearancePreferences: normalizeAppearancePreferences({ codeFont: "menlo", messageTimeFormat: "system" }), recentProjects: ["/preserved-fixture"] });
    const p = new ProductProjection("s", "fixture");
    const events = [
      { type: SessionEventType.TurnStarted, payload: { turnNumber: 1, input: "Recorded prompt", messageId: "u" } },
      { type: SessionEventType.ModelStreaming, payload: { kind: "text_start", delta: "", done: false, assistantMessageId: "a", partId: "ap" } },
      { type: SessionEventType.ModelStreaming, payload: { kind: "text_delta", delta: "Recorded reply", done: false, assistantMessageId: "a", partId: "ap" } },
      { type: SessionEventType.TurnComplete, payload: { response: "Recorded reply", tokenCount: 2, toolCallCount: 0, duration: 3000, resultType: "success" } },
    ];
    events.forEach((e, i) => p.applyEvent({ ...e, id: `e${i}`, sessionId: "s", turnId: "recorded", traceId: "live", timestamp: new Date(start + i * 1000), sequenceNumber: i + 1 } as SessionEvent));
    const actual = p.getSnapshot().rows.window;
    const legacy = actual.map(({ recordedAt: _recorded, ...row }) => ({ ...row, rowId: row.rowId + 100, entityId: `${row.entityId}-legacy`, turnId: "legacy", productTurnId: "legacy", ...("recordedEndedAt" in row ? { recordedEndedAt: undefined } : {}) }));
    await writeFile(join(directory, "rows.json"), JSON.stringify([...actual, ...legacy]));
  }
  await app.whenReady();
  window = new BrowserWindow({ show: false, width: 1300, height: 1400, webPreferences: { preload: join(directory, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.webContents.on("console-message", (_e, _level, message) => console.log("renderer:", message));
  await window.loadFile(join(directory, "index.html"));
  await until('document.querySelector("main[data-ready=true]") !== null', "production components");
  await until('document.querySelectorAll("#conversation time").length === 3', "prompt/reply/completion timestamps");
  assert.equal(await evaluate('document.querySelectorAll("[data-fixture-turn=legacy] time").length'), 0);
  const instants = await evaluate('Array.from(document.querySelectorAll("#conversation time")).map(e=>e.dateTime)');
  assert.deepEqual(instants, [start, start+1000, start+3000].map((at) => new Date(at).toISOString()));
  assert.ok(await evaluate('Array.from(document.querySelectorAll("#conversation time")).some(e=>e.textContent.startsWith("Completed "))'));
  if (phase === "initial") {
    for (const [label, format] of [["12-hour", "12-hour"], ["24-hour", "24-hour"], ["System", "system"], ["24-hour", "24-hour"]]) {
      const previous = updates;
      await select(label!);
      await until(`document.querySelector('[aria-label="Message time format"]').textContent.includes(${JSON.stringify(label)})`, "updated control");
      while (updates === previous) await delay(20);
      assert.equal((await service.get()).appearancePreferences?.messageTimeFormat, format);
      const expected = new Intl.DateTimeFormat("en-US", { hour:"2-digit",minute:"2-digit", hourCycle: format === "12-hour" ? "h12" : format === "24-hour" ? "h23" : new Intl.DateTimeFormat(undefined,{hour:"numeric"}).resolvedOptions().hourCycle }).format(start);
      await until(`document.querySelector('#conversation time').textContent.includes(${JSON.stringify(expected)})`, "rendered hour cycle");
    }
  } else {
    assert.equal((await service.get()).appearancePreferences?.messageTimeFormat, "24-hour");
    assert.equal(updates, 0, "restart loads the persisted setting without resaving it");
    assert.ok(await evaluate('document.querySelector("#conversation time").textContent.includes("23:05")'));
  }
  const stored = JSON.parse(await readFile(join(directory,"home/.orvlet/v2/setting.json"),"utf8"));
  assert.equal(stored.appearancePreferences.messageTimeFormat, "24-hour");
  assert.equal(stored.appearancePreferences.codeFont, "menlo");
  assert.deepEqual(stored.recentProjects, ["/preserved-fixture"]);
  await writeFile(join(directory, `${phase}.png`), (await window.webContents.capturePage()).toPNG());
  await writeFile(join(directory, `${phase}.json`), JSON.stringify({ passed: true, pid: process.pid, phase, updates, instants, settingsPath: join(directory,"home/.orvlet/v2/setting.json"), scope: "Production ConversationTurnGroup/ConversationRowView and AppearancePreferencesGroup; validated IPC; real settings service; isolated Electron process", limits: "Fixture projected event rows; no live agent, remote Host, model or packaged application qualification" }, null, 2));
}
void main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
