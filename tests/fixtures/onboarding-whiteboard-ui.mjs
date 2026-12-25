// Real source Electron app in an isolated profile with a scripted OpenAI-compatible model on
// 127.0.0.1 (specs/onboarding.md, specs/whiteboard.md). One launch, two checks:
// 1. First run: the welcome dialog appears for the first project with its tips; Start Orvlet closes
//    it and records settingsSyncFirstRunPromptHandled in setting.json.
// 2. Whiteboard: a board opened from the side pane, a stroke drawn with the mouse, Add to chat and
//    Send; the model request carries a PNG whose pixels contain the stroke.
// No voice, microphone, camera or screen capture is used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

const messagesOf = (body) => body.messages ?? [];
const lastUserText = (body) => JSON.stringify(messagesOf(body).filter((message) => message.role === "user").at(-1) ?? {});
const model = await startFakeModel([], {
  respond: (body) => {
    const user = lastUserText(body);
    if (user.includes("[[SKETCH]]")) return { text: ["Sketch received."] };
    return undefined;
  },
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 200000, inputFormat: { supportsText: true, supportsImage: true } } });
const directory = fixture.home;

// Shell isolation: a fake gh first on PATH and in the profile's shell files; zsh reads only this home.
const bin = join(directory, "bin");
await mkdir(bin, { recursive: true });
await writeFile(join(bin, "gh"), "#!/bin/sh\necho 'gh is not available in this fixture' >&2\nexit 1\n");
await chmod(join(bin, "gh"), 0o755);
const ghConfig = join(directory, ".config", "gh");
await mkdir(ghConfig, { recursive: true });
for (const file of [".zprofile", ".zshrc"]) {
  await writeFile(join(directory, file), `export PATH="${bin}:$PATH"\nexport GH_CONFIG_DIR="${ghConfig}"\n`);
}
// A fresh profile: no settingsSyncFirstRunPromptHandled, so first-run onboarding is expected.
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    voiceWakeWordEnabled: false,
    voiceConversationApprovals: false,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const output = process.env.ORVLET_FIXTURE_OUTPUT || directory;
const report = { directory, output, checks: [], errors: [], logs: [], passed: false, phase: "prepared" };
let app, page, pid;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}
process.once("exit", kill);
const watchdog = setTimeout(() => { report.failure = `watchdog during ${report.phase}`; void writeReport().finally(() => { kill(); process.exit(124); }); }, 300_000);
async function writeReport() { await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2)); }
async function phase(name) { report.phase = name; console.log("phase:", name); await writeReport(); }
async function waitFor(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100); }
  throw Error(`Timed out: ${label}`);
}
async function send(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}

try {
  await phase("launch");
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      PATH: `${bin}:${fixture.env.PATH}`,
      ZDOTDIR: directory,
      HISTFILE: join(directory, ".zsh_history"),
      GH_CONFIG_DIR: ghConfig,
      ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet onboarding whiteboard ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  report.pid = pid;
  if (process.env.ORVLET_FIXTURE_PID_FILE) await writeFile(process.env.ORVLET_FIXTURE_PID_FILE, String(pid));
  app.process().stdout.on("data", (chunk) => report.logs.push(String(chunk).slice(0, 400)));
  app.process().stderr.on("data", (chunk) => report.logs.push(String(chunk).slice(0, 400)));
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.errors.push(error.message));

  // 1. First-run onboarding.
  await phase("onboarding");
  await page.getByText("Welcome to Orvlet", { exact: true }).first().waitFor({ timeout: 60_000 });
  const tips = page.locator('section[aria-label="Tips"] li');
  await tips.first().waitFor();
  const tipTexts = await tips.allInnerTexts();
  report.tips = tipTexts;
  assert.equal(tipTexts.length, 4, JSON.stringify(tipTexts));
  assert.match(tipTexts[0], /^Press .+ to search tasks, files and commands\.$/u);
  await page.screenshot({ path: join(output, "onboarding-welcome.png") });
  assert.notEqual(JSON.parse(await readFile(settingsPath, "utf8")).settingsSyncFirstRunPromptHandled, true);
  await page.getByRole("button", { name: "Start Orvlet" }).click();
  await waitFor(async () => JSON.parse(await readFile(settingsPath, "utf8")).settingsSyncFirstRunPromptHandled === true, "first-run flag written");
  await waitFor(async () => (await page.getByText("Welcome to Orvlet", { exact: true }).count()) === 0, "welcome closed");
  report.checks.push(`First run: welcome dialog with ${tipTexts.length} tips appeared; Start Orvlet closed it and wrote settingsSyncFirstRunPromptHandled=true`);

  // 2. Whiteboard to chat.
  await phase("whiteboard");
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click();
  await page.locator('[data-side-pane-open-tab-item="whiteboard"]').click();
  const canvas = page.getByLabel("Whiteboard canvas");
  await canvas.waitFor();
  const box = await canvas.boundingBox();
  assert.ok(box && box.width > 50 && box.height > 50, JSON.stringify(box));
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.mouse.down();
  for (let step = 1; step <= 20; step += 1) {
    await page.mouse.move(box.x + box.width * (0.2 + step * 0.03), box.y + box.height * (0.3 + step * 0.02));
  }
  await page.mouse.up();
  await page.screenshot({ path: join(output, "whiteboard.png") });
  await page.getByRole("button", { name: "Add to chat" }).first().click();
  // The composer shows the attached PNG (as a named chip or a thumbnail).
  await waitFor(
    async () =>
      (await page.getByText("Whiteboard 1", { exact: false }).count()) > 2 ||
      (await page.locator('img[alt*="Whiteboard 1"], [title*="Whiteboard 1.png"], [aria-label*="Whiteboard 1.png"]').count()) > 0,
    "whiteboard image attached to the composer",
    15_000,
  );
  await page.screenshot({ path: join(output, "whiteboard-attached.png") });
  const beforeSketch = model.turnRequests.length;
  await send("Describe the sketch [[SKETCH]]");
  await page.getByText("Sketch received.", { exact: true }).waitFor({ timeout: 60_000 });
  const sketchRequest = model.turnRequests.slice(beforeSketch).find((body) => lastUserText(body).includes("[[SKETCH]]"));
  assert.ok(sketchRequest, "the model received the sketch message");
  await writeFile(
    join(output, "sketch-request.json"),
    JSON.stringify(sketchRequest.messages, (_key, value) => (typeof value === "string" && value.length > 300 ? `${value.slice(0, 120)}…(${value.length})` : value), 2),
  );
  const dataUrl = /data:image\/png;base64,([A-Za-z0-9+/=]+)/u.exec(JSON.stringify(sketchRequest.messages))?.[1];
  assert.ok(dataUrl, "the message carries a PNG image");
  const pixels = await app.evaluate(({ nativeImage }, base64) => {
    const image = nativeImage.createFromBuffer(Buffer.from(base64, "base64"));
    const { width, height } = image.getSize();
    const bitmap = image.toBitmap();
    let dark = 0;
    for (let index = 0; index < bitmap.length; index += 4) {
      if (bitmap[index] < 100 && bitmap[index + 1] < 100 && bitmap[index + 2] < 100) dark += 1;
    }
    return { width, height, dark };
  }, dataUrl);
  report.sketch = pixels;
  assert.equal(pixels.width, 1280);
  assert.equal(pixels.height, 800);
  assert.ok(pixels.dark > 200, `the stroke is in the image: ${JSON.stringify(pixels)}`);
  report.checks.push(`Whiteboard: drawn board added to chat and sent; the model request had a ${pixels.width}x${pixels.height} PNG with ${pixels.dark} stroke pixels`);

  report.passed = true;
  await phase("passed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  await writeReport();
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    const quit = app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await Promise.race([quit, delay(5_000)]);
  }
  kill();
  await model.close();
  await writeReport();
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks, failure: report.failure ?? null }, null, 2));
}
