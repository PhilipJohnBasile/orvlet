// Top chrome band in the source desktop app (DESIGN.md, "workspace top chrome"). One disposable
// profile, one Git project, one scripted loopback model reply so a task and its tab exist. For the
// Light and Dark app themes the fixture captures the window and samples the composited pixels of:
//   sidebar   the left sidebar column (#sidebar)
//   toolbar   the workbench toolbar row (Chat/Code, layout)
//   header    the workspace header strip (help/terminal/panel icons)
//   tabStrip  the open-task tab strip
//   content   the chat surface below the tab strip
// Each sample is the most common colour of that element's rect in the full-window screenshot, so it
// is the real result of vibrancy/translucency, not a DOM colour read. The band passes when sidebar, toolbar, header and
// tab strip are equal and the content keeps its own surface. With the side pane open it also
// captures the Tools landing that holds Files, Search, Changes, Terminal, Run and Preview.
//
// Run: lane.sh app <worker> -- node --import tsx tests/fixtures/top-chrome-band-real-app.mjs
// Env: ORVLET_TEST_OUT_DIR (output directory).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const outDir = process.env.ORVLET_TEST_OUT_DIR ?? join(tmpdir(), `orvlet-top-chrome-${process.pid}`);
await mkdir(outDir, { recursive: true });
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-top-chrome-")));
const repo = join(base, "orbit");
await mkdir(repo, { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "fixture@example.test");
git("config", "user.name", "Fixture");
await writeFile(join(repo, "README.md"), "# Orbit\n");
git("add", ".");
git("commit", "-qm", "base");

const model = await startScriptedModel((_text, _body, offersTools) => (offersTools ? { text: "The top chrome band reply." } : undefined));
const report = { scope: "Source Electron app, disposable HOME and profile, mock keychain, loopback scripted model", outDir, runs: [], passed: false };
const save = () => writeFile(join(outDir, "receipt.json"), JSON.stringify(report, null, 2));

const REGIONS = {
  sidebar: "#sidebar",
  toolbar: '[data-testid="workspace-workbench-toolbar"]',
  header: '[data-testid="workspace-header"]',
  tabStrip: '[data-testid="open-task-tab-strip"]',
};

// Most common colour of a CSS-pixel rect of one full-window screenshot. A clipped element
// screenshot composites translucent (vibrancy) surfaces differently, so all regions come from the
// same full capture, exactly as the window shows them.
async function modeColor(app, shot, clip) {
  const { data } = await app.evaluate(({ nativeImage }, [b64, rect]) => {
    const image = nativeImage.createFromBuffer(Buffer.from(b64, "base64"));
    const scale = image.getSize().width / rect.viewportWidth;
    const crop = image.crop({ x: Math.round(rect.x * scale), y: Math.round(rect.y * scale), width: Math.max(1, Math.round(rect.width * scale)), height: Math.max(1, Math.round(rect.height * scale)) });
    return { data: crop.toBitmap().toString("base64") };
  }, [shot.b64, { ...clip, viewportWidth: shot.viewportWidth }]);
  const bytes = Buffer.from(data, "base64");
  const counts = new Map();
  for (let i = 0; i + 3 < bytes.length; i += 4) {
    const key = `${bytes[i + 2]},${bytes[i + 1]},${bytes[i]}`; // BGRA
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [key, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const [r, g, b] = key.split(",").map(Number);
  return { rgb: [r, g, b], hex: `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`, share: Math.round((count / (bytes.length / 4)) * 1000) / 1000 };
}

async function sample(app, page, png) {
  const shot = { b64: png.toString("base64"), viewportWidth: await page.evaluate(() => window.innerWidth) };
  const out = {};
  for (const [name, selector] of Object.entries(REGIONS)) {
    const locator = page.locator(selector).filter({ visible: true }).first();
    const box = (await locator.count()) ? await locator.boundingBox() : null;
    if (!box) {
      out[name] = null;
      continue;
    }
    // Inset by 2px so borders and the resize handle are excluded.
    const clip = { x: box.x + 2, y: box.y + 2, width: Math.max(1, box.width - 4), height: Math.max(1, box.height - 4) };
    out[name] = { box, ...(await modeColor(app, shot, clip)) };
  }
  const strip = out.tabStrip?.box ?? out.header?.box;
  if (strip) {
    const clip = { x: strip.x + 8, y: strip.y + strip.height + 12, width: Math.max(1, strip.width - 16), height: 60 };
    out.content = { box: clip, ...(await modeColor(app, shot, clip)) };
  }
  out.computed = await page.evaluate((regions) => {
    const read = (selector) => {
      const el = document.querySelector(selector);
      return el ? getComputedStyle(el).backgroundColor : null;
    };
    return {
      ...Object.fromEntries(Object.entries(regions).map(([name, selector]) => [name, read(selector)])),
      frame: read('[data-desktop-window-frame="true"]'),
      conversationFrame: read('[data-workspace-conversation-frame="true"]'),
      rootClass: document.documentElement.className,
    };
  }, REGIONS);
  return out;
}

const s0 = Date.now();
try {
  for (const [appearance, themePreference] of [["light", "orvlet-light"], ["dark", "orvlet-dark"]]) {
    const run = { appearance, shots: [], samples: {}, checks: [] };
    report.runs.push(run);
    const s = await launchDesktop({
      modelPort: model.port,
      workspaces: [repo],
      name: `top-chrome-${appearance}`,
      launchTimeoutMs: 180_000,
      watchdogMs: 600_000,
      extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
      setting: { themePreference, voiceInputEnabled: false, voiceConversationApprovals: false, computerUseEnabled: false, companionPetEnabled: false },
    });
    const { app, page } = s;
    try {
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        win?.setSize(1400, 900);
        win?.center();
      });
      // The empty new-task screen: its header must match too (owner screenshot 2026-10-26).
      await page.getByTestId("v4-composer-input").filter({ visible: true }).first().waitFor({ timeout: 60_000 });
      await page.mouse.move(700, 600);
      await page.waitForTimeout(800);
      const draftShot = `${appearance}-draft.png`;
      run.shots.push(draftShot);
      run.samples.draft = await sample(app, page, await page.screenshot({ path: join(outDir, draftShot), timeout: 15_000 }));
      // Two tasks, so the open-task tab strip is shown (specs/session-tab-strip.md).
      for (const [index, prompt] of ["Show the top chrome band", "Second task for the tab strip"].entries()) {
        if (index > 0) {
          const button = page.getByTestId("conversation-new-task").filter({ visible: true }).first();
          if (await button.count()) await button.click();
          else await page.keyboard.press("Meta+n");
          await page.waitForTimeout(800);
        }
        const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
        await composer.click();
        await page.keyboard.insertText(prompt);
        await page.keyboard.press("Enter");
        await page.getByText("top chrome band reply", { exact: false }).nth(0).waitFor({ timeout: 90_000 });
        await page.waitForTimeout(1500);
      }
      await page.locator(REGIONS.tabStrip).filter({ visible: true }).first().waitFor({ timeout: 30_000 });
      await page.mouse.move(700, 600);
      await page.waitForTimeout(800);
      const shot = `${appearance}-chat.png`;
      run.shots.push(shot);
      run.samples.chat = await sample(app, page, await page.screenshot({ path: join(outDir, shot), timeout: 15_000 }));

      // Side pane open: the Tools landing holds the project tools; the band must still match.
      await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click();
      await page.getByText("Find in files", { exact: false }).first().waitFor({ timeout: 30_000 }).catch(() => {});
      await page.mouse.move(700, 600);
      await page.waitForTimeout(800);
      const paneShot = `${appearance}-side-pane-tools.png`;
      run.shots.push(paneShot);
      run.samples.sidePane = await sample(app, page, await page.screenshot({ path: join(outDir, paneShot), timeout: 15_000 }));

      // Terminal panel open below the chat: the band and content keep one colour.
      await page.getByTestId("terminal-toggle").filter({ visible: true }).first().click();
      await page.waitForTimeout(2500);
      await page.mouse.move(700, 300);
      const termShot = `${appearance}-terminal.png`;
      run.shots.push(termShot);
      run.samples.terminal = await sample(app, page, await page.screenshot({ path: join(outDir, termShot), timeout: 15_000 }));

      for (const [phase, sm] of Object.entries(run.samples)) {
        const band = ["sidebar", "toolbar", "header", "tabStrip"].filter((name) => sm[name]);
        const hexes = band.map((name) => sm[name].hex);
        const equal = new Set(hexes).size === 1;
        run.checks.push({ phase, check: `band ${band.join("/")} equal`, pass: equal, values: Object.fromEntries(band.map((n) => [n, sm[n].hex])) });
        // Owner 2026-10-26: the title bars, the sidebar and the content are one colour.
        run.checks.push({ phase, check: "content matches the band", pass: Boolean(sm.content) && sm.content.hex === sm.sidebar?.hex, content: sm.content?.hex });
      }
    } finally {
      await s.close();
    }
  }
  report.passed = report.runs.every((run) => run.checks.every((c) => c.pass));
} catch (error) {
  report.error = String(error?.stack ?? error);
} finally {
  report.durationMs = Date.now() - s0;
  await save();
  await model.close?.();
  console.log(JSON.stringify(report.runs.map((r) => ({ appearance: r.appearance, checks: r.checks })), null, 2));
  console.log(`RESULT ${report.passed ? "PASS" : "FAIL"} ${outDir}`);
  process.exit(report.passed ? 0 : 1);
}
