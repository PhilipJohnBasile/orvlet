// Electron main for the row 1396 secret-display acceptance (scripts/verify-secret-display-electron.mjs).
// Loads the production tool cards in a real Chromium renderer, blocks all network, and checks that
// the drawn page never contains the fixture secret until a confirmed reveal of one card, that Cancel
// keeps it hidden, that the other card stays masked, and that Hide masks it again.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, Menu, session } from "electron";

const directory = process.env.ORVLET_SECRET_DISPLAY_FIXTURE_DIR!;
const SECRET = "Zq7xV9mK2pL4wN8t";
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
let window: BrowserWindow;
let externalRequests = 0;
const errors: string[] = [];
const timer = setTimeout(() => {
  console.error("Secret display fixture timed out");
  app.exit(1);
}, 60_000);
const evaluate = (expression: string) => window.webContents.executeJavaScript(expression);
async function poll(expression: string) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    if (await evaluate(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${expression}; ${await evaluate("document.body.innerText.slice(0,2500)")}`);
}
const html = (selector = "body") => evaluate(`document.querySelector(${JSON.stringify(selector)}).innerHTML`) as Promise<string>;
const visible = (selector = "body") => evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`) as Promise<string>;
const fragments = [SECRET, SECRET.slice(0, 8), SECRET.slice(8)];
const leaks = (text: string) => fragments.some((part) => text.includes(part));
async function click(selector: string) {
  await poll(`document.querySelector(${JSON.stringify(selector)}) !== null`);
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await new Promise((resolve) => setTimeout(resolve, 80));
}
async function confirm(label: string) {
  await poll("document.querySelector('[data-testid=secret-reveal-confirm]') !== null");
  await evaluate(
    `[...document.querySelector('[data-testid=secret-reveal-confirm]').querySelectorAll('button')].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click()`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
}
async function expandAll() {
  // Open every collapsed card body so output and error are mounted, as a user would.
  await evaluate("document.querySelectorAll('[data-card] [aria-expanded=false]').forEach((el) => el.click())");
  await new Promise((resolve) => setTimeout(resolve, 150));
}
async function run() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:|^wss?:/.test(details.url);
    if (external) externalRequests++;
    done({ cancel: external });
  });
  window = new BrowserWindow({ width: 1200, height: 1000, show: true, webPreferences: { contextIsolation: true, sandbox: true } });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") {
      errors.push(event.message);
      console.error(event.message);
    }
  });
  await window.loadFile(join(directory, "index.html"));
  await poll("document.querySelector('main[data-ready=true]') !== null");
  await expandAll();
  const maskedHtml = await html();
  assert.ok(!leaks(maskedHtml), "no clear secret anywhere in the rendered DOM before a reveal");
  const maskedText = await visible();
  assert.match(maskedText, /••••••••/u);
  assert.match(maskedText, /;echo hi/u, "the command after a separator stays readable");
  await writeFile(join(directory, "masked.png"), (await window.webContents.capturePage()).toPNG());

  await click("[data-card=bash] [data-testid=secret-reveal]");
  await confirm("Cancel");
  assert.ok(!leaks(await html()), "Cancel reveals nothing");

  await click("[data-card=bash] [data-testid=secret-reveal]");
  await confirm("Show secrets");
  await expandAll();
  await poll(`document.querySelector('[data-card=bash]').innerText.includes(${JSON.stringify(SECRET)})`);
  assert.ok(!leaks(await html("[data-card=generic]")), "the other card stays masked");
  await writeFile(join(directory, "revealed.png"), (await window.webContents.capturePage()).toPNG());

  await click("[data-card=bash] [data-testid=secret-hide]");
  await expandAll();
  assert.ok(!leaks(await html()), "Hide masks the card again");
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        platform: process.platform,
        surface: "Production ToolCallBlock (Bash execute card and generic card) and ConfirmDialogHost in a sandboxed Chromium renderer",
        forms: ["quoted-argument assignment with a space", "PASSWORD=…;echo hi", "curl -u user:pass", "?token=", "ANSI-coloured db_pass", "full-width PASSWORD", "mysql -p", "GITHUB_PAT", "multi-line quoted value", "set password …", "secret_key_base = …", "zero-width split name"],
        maskedBeforeReveal: true,
        cancelKeepsMasked: true,
        confirmedRevealOneCardOnly: true,
        hideMasksAgain: true,
        externalRequests,
        limitations: "Synthetic tool rows in a development renderer; not a packaged app, real agent session or replay view",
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
