import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, Menu, session } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";

const directory = process.env.ORVLET_SHORTCUT_FIXTURE_DIR!;
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
const settings = createSettingService();
let window: BrowserWindow;
let externalRequests = 0;
let updates = 0;
const errors: string[] = [];
const timer = setTimeout(() => {
  console.error("Shortcut fixture timed out");
  app.exit(1);
}, 60_000);
const evaluate = (expression: string) => window.webContents.executeJavaScript(expression);
async function poll(expression: string) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    if (await evaluate(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(
    `Timed out: ${expression}; ${await evaluate("document.body.innerText.slice(0,2500)")}`,
  );
}
const selections = () =>
  evaluate("JSON.parse(document.querySelector('#selection').dataset.selected)") as Promise<
    string[]
  >;
async function click(selector: string) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}
async function key(keyCode: string, modifiers: Array<"meta" | "control" | "shift" | "alt"> = []) {
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await new Promise((resolve) => setTimeout(resolve, 60));
}
const primary: "meta" | "control" = process.platform === "darwin" ? "meta" : "control";
async function open() {
  await window.loadFile(join(directory, "index.html"));
  await poll("document.querySelector('main[data-ready=true]') !== null");
  await evaluate(
    `(() => { const input = document.querySelector('[data-testid=settings-shortcut-search-input]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'goToTask'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`,
  );
  await poll("document.querySelectorAll('[data-testid^=settings-shortcut-row-]').length === 9");
}
async function run() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:|^wss?:/.test(details.url);
    if (external) externalRequests++;
    done({ cancel: external });
  });
  ipcMain.handle("shortcut-fixture:get", () => settings.get());
  ipcMain.handle("shortcut-fixture:update", async (_event, patch) => {
    updates++;
    await settings.update(patch);
  });
  window = new BrowserWindow({
    width: 1150,
    height: 1050,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(directory, "preload.js"),
    },
  });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") {
      errors.push(event.message);
      console.error(event.message);
    }
  });
  await open();
  const rowCount = await evaluate(
    "document.querySelectorAll('[data-task-item-key], [data-grouped-task-key]').length",
  );
  assert.equal(rowCount, 10, "drag overlay is not an additional interactive row");
  await evaluate("document.querySelector('#composer').focus()");
  const expected = [
    "/fixture/shared-path:pinned",
    "ssh:alpha:shared-id",
    "ssh:beta:shared-id",
    ...Array.from({ length: 6 }, (_, index) => `/fixture/shared-path:task-${index + 4}`),
  ];
  for (let index = 1; index <= 9; index++) await key(String(index), [primary]);
  assert.deepEqual(
    await selections(),
    expected,
    "all nine defaults follow visible DOM order and preserve remote identity",
  );
  assert.equal(await evaluate("document.querySelector('#plain-digits').textContent"), "0");
  await click("#collapse");
  await key("2", [primary]);
  assert.equal((await selections()).at(-1), "/fixture/shared-path:hidden");
  await click("#collapse");
  await click("#short-list");
  const beforeOutOfRange = await selections();
  await key("9", [primary]);
  assert.deepEqual(await selections(), beforeOutOfRange, "past-end command is a no-op");
  await click("#short-list");

  await click('[data-testid="settings-shortcut-edit-goToTask2-0"]');
  await key("1", [primary]);
  await poll("document.querySelector('[data-testid=settings-shortcut-error-goToTask2]') !== null");
  assert.equal(updates, 0, "conflicting binding is rejected without writing settings");
  assert.deepEqual(await selections(), beforeOutOfRange, "recording never dispatches a task jump");
  await key("ESCAPE");
  await click('[data-testid="settings-shortcut-edit-goToTask2-0"]');
  await key("2", [primary, "shift"]);
  await poll(
    "JSON.parse(document.querySelector('#settings').textContent).goToTask2?.[0]?.includes('Shift')",
  );
  const remapped = (await settings.get()).shortcutBindings?.goToTask2;
  assert.equal(remapped?.length, 1);
  const beforeRemap = await selections();
  await key("2", [primary]);
  assert.deepEqual(await selections(), beforeRemap, "old default stops dispatching after remap");
  await key("2", [primary, "shift"]);
  assert.equal((await selections()).length, beforeRemap.length + 1);
  assert.equal((await selections()).at(-1), "ssh:alpha:shared-id");
  await writeFile(
    join(directory, "remapped.png"),
    (await window.webContents.capturePage()).toPNG(),
  );

  await open();
  assert.deepEqual((await settings.get()).shortcutBindings?.goToTask2, remapped);
  await key("2", [primary]);
  assert.deepEqual(await selections(), []);
  await key("2", [primary, "shift"]);
  assert.deepEqual(await selections(), ["ssh:alpha:shared-id"]);
  await click('[data-testid="settings-shortcut-clear-goToTask2"]');
  await poll("JSON.parse(document.querySelector('#settings').textContent).goToTask2?.length === 0");
  await open();
  await key("2", [primary]);
  await key("2", [primary, "shift"]);
  assert.deepEqual(await selections(), [], "cleared binding remains disabled after reload");
  await key("1", [primary]);
  assert.deepEqual(
    await selections(),
    ["/fixture/shared-path:pinned"],
    "other bindings remain intact",
  );
  await evaluate("document.querySelector('#composer').focus()");
  await key("2");
  assert.equal(await evaluate("document.querySelector('#plain-digits').textContent"), "1");
  assert.deepEqual(
    await selections(),
    ["/fixture/shared-path:pinned"],
    "plain digits are not task shortcuts",
  );
  const saved = JSON.parse(
    await readFile(join(process.env.HOME!, ".orvlet/v2/setting.json"), "utf8"),
  );
  assert.deepEqual(saved.shortcutBindings.goToTask2, []);
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  await writeFile(join(directory, "cleared.png"), (await window.webContents.capturePage()).toPNG());
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        platform: process.platform,
        input: "Electron webContents.sendInputEvent native keyboard events",
        surface:
          "Production useAppKeyboard, TaskListItem, GroupedTaskRow, ShortcutSettingsSection, createSettingService",
        defaults: expected,
        rowCount,
        collapsedRowSkipped: true,
        expandedRowSelectable: true,
        remoteSamePathIdentityPreserved: true,
        outOfRangeNoOp: true,
        dragOverlayExcluded: true,
        conflictRejectedWithoutWrite: true,
        recordingDoesNotNavigate: true,
        remapped,
        remapPersistedAfterReload: true,
        clearPersistedAfterReload: true,
        modifiedPermissionDigitsIgnored: true,
        plainDigitsDoNotNavigate: true,
        updates,
        externalRequests,
        limitations:
          "Synthetic task summaries and callback capture in a development renderer; not full App/sidebar data projection, remote connection, approval RPC, packaged build or Windows/Linux native keyboard acceptance",
      },
      null,
      2,
    ),
  );
}
run()
  .then(() => {
    clearTimeout(timer);
    app.exit(0);
  })
  .catch((error) => {
    clearTimeout(timer);
    console.error(error);
    app.exit(1);
  });
