import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, Menu, session } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
const directory = process.env.ORVLET_PLAIN_COMPOSER_FIXTURE_DIR!;
const settings = createSettingService();
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
let window: BrowserWindow;
let failSave = false;
const errors: string[] = [];
const restarting = process.env.ORVLET_PLAIN_COMPOSER_PHASE === "restart";
const receipt: Record<string, unknown> = { directory, pid: process.pid };
const timeout = setTimeout(() => app.exit(1), 90_000);
const evaluate = (code: string) => window.webContents.executeJavaScript(code);
const snap = () => evaluate("window.composerProbe.snapshot()");
async function poll(code: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await evaluate(code)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out: ${code}`);
}
async function clickToggle() {
  const point = await evaluate(
    `(() => { const e=document.querySelector('[data-testid="settings-plain-text-composer"]'); e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)} })()`,
  );
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
  window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
}
async function mode(plain: boolean) {
  await poll(
    `document.querySelector('[data-testid="settings-plain-text-composer"]')?.disabled === false`,
  );
  await clickToggle();
  await poll(`window.composerProbe?.snapshot().settings === ${plain}`);
  await poll(
    `window.composerProbe.snapshot().nodes.every(n => !n.mention || n.plain === ${plain})`,
  );
}
async function open() {
  await window.loadFile(join(directory, "index.html"));
  await poll(`Boolean(document.querySelector('main[data-ready="true"]') && window.composerProbe)`);
}
async function enter(modifiers: string[] = []) {
  await evaluate("window.composerProbe.focus()");
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return", modifiers });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return", modifiers });
  await new Promise((resolve) => setTimeout(resolve, 60));
}
async function run() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, done) =>
    done({ cancel: /^https?:|^wss?:/.test(details.url) }),
  );
  ipcMain.handle("plain-composer-settings", async (_event, method, patch) => {
    if (method === "get") return settings.get();
    if (failSave) throw new Error("Injected settings write failure");
    return settings.update(patch);
  });
  window = new BrowserWindow({
    width: 1100,
    height: 750,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(directory, "preload.js"),
    },
  });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error" && !event.message.includes("Injected settings write failure"))
      errors.push(event.message);
  });
  await open();
  if (restarting) {
    const saved = JSON.parse(await readFile(join(directory, "restart-draft.json"), "utf8"));
    assert.equal((await snap()).settings, true);
    await evaluate(`window.composerProbe.importState(${JSON.stringify(saved.draft)})`);
    await poll(`window.composerProbe.snapshot().canonical === ${JSON.stringify(saved.canonical)}`);
    await poll("window.composerProbe.snapshot().nodes.some(n=>n.mention && n.plain)");
    const restored = await snap();
    assert.deepEqual(
      restored.nodes.find((n: { mention: unknown }) => n.mention).mention,
      saved.mention,
    );
    assert.ok(
      restored.nodes.every(
        (n: { format: number; style: string }) => n.format === 0 && n.style === "",
      ),
    );
    assert.equal(await evaluate("window.composerProbe.copy()"), saved.canonical);
    assert.deepEqual(errors, []);
    receipt.passed = true;
    receipt.canonical = restored.canonical;
    receipt.preference = true;
    return;
  }
  assert.equal((await snap()).settings, false);
  assert.equal(
    await evaluate(
      "document.querySelector('[data-testid=plain-composer]').getAttribute('aria-multiline')",
    ),
    "true",
  );
  assert.ok(
    await evaluate(
      "document.querySelector('[data-testid=plain-composer]').getAttribute('aria-label')",
    ),
  );
  await evaluate("window.composerProbe.seed()");
  await poll("window.composerProbe.snapshot().nodes.some(n=>n.mention)");
  const before = await snap();
  const canonical = before.canonical;
  const originalMention = before.nodes.find((n: { mention: unknown }) => n.mention).mention;
  await mode(true);
  let after = await snap();
  assert.equal(after.sameEditor, true);
  assert.equal(after.canonical, canonical);
  assert.deepEqual(
    after.nodes.find((n: { mention: unknown }) => n.mention).mention,
    originalMention,
  );
  assert.ok(
    after.nodes.every((n: { format: number; style: string }) => n.format === 0 && n.style === ""),
  );
  assert.equal(
    await evaluate(
      "document.querySelector('[data-mention-presentation=plain]').classList.contains('prompt-mention')",
    ),
    false,
  );
  assert.equal(await evaluate("window.composerProbe.copy()"), canonical);
  assert.equal(await evaluate("window.composerProbe.format()"), true);
  assert.ok(
    (await snap()).nodes.every(
      (n: { format: number; style: string }) => n.format === 0 && n.style === "",
    ),
  );
  const attachment = await evaluate("window.composerProbe.preparedAttachments()");
  assert.equal(attachment.length, 1);
  assert.equal(attachment[0].ref, "attachment://existing-attachment");
  await enter();
  await poll("window.composerProbe.snapshot().submitted.length === 1");
  assert.equal((await snap()).submitted[0], canonical);
  await evaluate("window.composerProbe.setBlocked(true)");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await enter();
  assert.equal((await snap()).submitted.length, 1);
  await evaluate("window.composerProbe.setBlocked(false)");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await enter(["shift"]);
  assert.equal((await snap()).submitted.length, 1);
  await evaluate("window.composerProbe.seed()");
  await poll(`window.composerProbe.snapshot().canonical === ${JSON.stringify(canonical)}`);
  await evaluate("window.composerProbe.paste()");
  await poll("window.composerProbe.snapshot().canonical.includes('<b>literal paste</b>')");
  assert.ok(
    (await snap()).nodes.every(
      (n: { format: number; style: string }) => n.format === 0 && n.style === "",
    ),
  );
  await evaluate("window.composerProbe.seed()");
  await poll(`window.composerProbe.snapshot().canonical === ${JSON.stringify(canonical)}`);
  await evaluate("window.composerProbe.edit(' appended')");
  await poll("window.composerProbe.snapshot().canonical.endsWith(' appended')");
  await evaluate("window.composerProbe.undo()");
  await poll(`window.composerProbe.snapshot().canonical === ${JSON.stringify(canonical)}`);
  assert.ok(
    (await snap()).nodes.every((n: { mention: unknown; plain: boolean }) => !n.mention || n.plain),
  );
  await evaluate("window.composerProbe.redo()");
  await poll("window.composerProbe.snapshot().canonical.endsWith(' appended')");
  await mode(false);
  assert.equal((await snap()).nodes.find((n: { mention: unknown }) => n.mention).text, "notes.md");
  assert.equal((await snap()).canonical, canonical + " appended");
  await mode(true);
  await evaluate("window.composerProbe.composition(true)");
  await poll("window.composerProbe.snapshot().composing === true");
  await evaluate(
    "document.querySelector('[data-testid=plain-composer]').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter', bubbles:true, cancelable:true, isComposing:true}))",
  );
  assert.equal((await snap()).submitted.length, 1);
  await clickToggle();
  await poll("window.composerProbe.snapshot().settings === false");
  assert.equal((await snap()).nodes.find((n: { mention: unknown }) => n.mention).plain, true);
  // Two preference changes during the same composition must apply only the latest accepted state.
  await clickToggle();
  await poll("window.composerProbe.snapshot().settings === true");
  await clickToggle();
  await poll("window.composerProbe.snapshot().settings === false");
  await evaluate("window.composerProbe.composition(false)");
  await poll("window.composerProbe.snapshot().nodes.some(n=>n.mention && n.plain === false)");
  assert.equal((await snap()).submitted.length, 1);
  await mode(true);
  const savedDraft = (await snap()).json;
  const savedCanonical = (await snap()).canonical;
  const settingsPath = join(process.env.HOME!, ".orvlet/v2/setting.json");
  const savedFile = await readFile(settingsPath, "utf8");
  assert.equal(JSON.parse(savedFile).composerPlainText, true);
  failSave = true;
  await clickToggle();
  await poll("Boolean(document.querySelector('[role=alert]'))");
  assert.equal((await snap()).settings, true);
  assert.equal(await readFile(settingsPath, "utf8"), savedFile);
  failSave = false;
  await open();
  assert.equal((await snap()).settings, true);
  await evaluate(`window.composerProbe.importState(${JSON.stringify(savedDraft)})`);
  await poll(`window.composerProbe.snapshot().canonical === ${JSON.stringify(savedCanonical)}`);
  await poll("window.composerProbe.snapshot().nodes.some(n=>n.mention && n.plain)");
  after = await snap();
  assert.deepEqual(
    after.nodes.find((n: { mention: unknown }) => n.mention).mention,
    originalMention,
  );
  assert.deepEqual(await evaluate("window.composerProbe.preparedAttachments()"), attachment);
  assert.deepEqual(errors, []);
  await writeFile(
    join(directory, "plain-composer.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
  await writeFile(
    join(directory, "restart-draft.json"),
    JSON.stringify({ draft: savedDraft, canonical: savedCanonical, mention: originalMention }),
  );
  receipt.passed = true;
  receipt.canonical = canonical;
  receipt.reopenedCanonical = savedCanonical;
  receipt.attachment = attachment;
  receipt.assertions = [
    "Real Settings service save and reopen",
    "Same Lexical editor and canonical reference identity across modes",
    "Literal copy and actual Enter submission",
    "Rich paste stays plain; undo/redo reproject current mode",
    "Submit-disabled and Shift+Enter guards",
    "Synthetic IME composition defers multiple toggles to latest state",
    "Actual attachment hook retains existing reference",
    "Write failure preserves accepted setting and file",
    "Reopened editor imports legacy JSON and restores plain presentation",
  ];
}
void run()
  .catch((error) => {
    receipt.passed = false;
    receipt.error = String(error);
    console.error(error);
  })
  .finally(async () => {
    clearTimeout(timeout);
    await writeFile(
      join(directory, restarting ? "restart-receipt.json" : "receipt.json"),
      JSON.stringify(receipt, null, 2) + "\n",
    );
    window?.destroy();
    app.exit(receipt.passed ? 0 : 1);
  });
