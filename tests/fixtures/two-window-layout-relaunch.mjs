// Opt-in Electron acceptance for row 421 (specs/desktop-windows.md, "Restore New Windows"): the
// first window and a File > New Window keep independently keyed side-pane layouts across a real
// quit and relaunch. Both windows get non-default, distinct layouts (dock, lower-region kinds and
// divider), and the restore is checked visibly by reopening tabs of both kinds in each window.
// Independent reviewer variant (2026-10-01). Disposable home, mock keychain, loopback model only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  desktopAppPath,
  launchDesktop,
  quitDesktop,
  waitFor,
} from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output =
  process.env.ORVLET_FIXTURE_OUTPUT ||
  join(root, "docs/parity-workstreams/receipts/row-421", `session-${Date.now()}`);
const report = { output, phase: "prepared", windows: {}, passed: false };
let app;
let model;
let fixture;

async function phase(name) {
  report.phase = name;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
}

/** Main windows that show the workspace composer, keyed by their mainWindowKey (or "first"). */
async function mainWindows(expected) {
  return waitFor(
    async () => {
      const found = new Map();
      for (const page of app.windows()) {
        const url = page.url();
        if (!url.includes("index.html") && !url.startsWith("http")) continue;
        const count = await page
          .getByTestId("v4-composer-input")
          .count()
          .catch(() => 0);
        if (!count) continue;
        found.set(new URL(url).searchParams.get("mainWindowKey") ?? "first", page);
      }
      return found.size >= expected ? found : false;
    },
    `${expected} main windows with a composer`,
    60_000,
  );
}

const dockOf = (page) =>
  page.locator("[data-workspace-body-panel-group]").first().getAttribute("data-side-pane-dock");

async function ensureSidePaneOpen(page) {
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.waitFor({ timeout: 20_000 });
  if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand"))
    await toggle.click();
}

async function switchDock(page) {
  await page.bringToFront();
  await page.keyboard.press("Meta+k");
  const search = page.getByPlaceholder("Search actions, tasks, or files");
  await search.waitFor({ timeout: 10_000 });
  await search.fill("Move side pane to the other side");
  await page.getByText("Move side pane to the other side", { exact: true }).click();
}

async function storage(page) {
  return page.evaluate(() => ({
    regionLayout: JSON.parse(localStorage.getItem("orvlet-side-pane-regions:v1") ?? "null"),
    windowLayouts: JSON.parse(localStorage.getItem("orvlet-side-pane-window-layouts:v1") ?? "null"),
  }));
}

const tabSel = (kind) =>
  kind === "whiteboard"
    ? "[data-side-pane-tab-id^='whiteboard']"
    : "[data-side-pane-tab-id*='find']";

/** Opens two tabs; a lone tab never sits in the lower region, so the upper kind comes first. */
async function openTwoTabs(page, order = ["find-in-files", "whiteboard"]) {
  await page.bringToFront();
  await page.locator(`[data-side-pane-open-tab-item="${order[0]}"]`).first().click();
  await page.locator(tabSel(order[0])).first().waitFor({ timeout: 20_000 });
  await page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first().click();
  await page.locator(`[data-side-pane-add-item="${order[1]}"]`).click();
  await page.locator(tabSel(order[1])).first().waitFor({ timeout: 20_000 });
}

async function moveToLower(page, selector) {
  await page.locator(selector).first().click({ button: "right" });
  await page.getByTestId("side-pane-move-tab").click();
}

async function nudge(page, key) {
  const divider = page.getByTestId("side-pane-region-divider");
  await divider.waitFor({ timeout: 20_000 });
  const before = Number(await divider.getAttribute("aria-valuenow"));
  await divider.focus();
  await divider.press(key);
  await divider.press(key);
  return { before, after: Number(await divider.getAttribute("aria-valuenow")) };
}

const regionOf = (page, prefix) =>
  page.evaluate((p) => {
    const tab = document.querySelector(
      `[data-side-pane-tab-id^='${p}'], [data-side-pane-tab-id*='${p}']`,
    );
    return (
      tab?.closest("[data-side-pane-region-drop]")?.getAttribute("data-side-pane-region-drop") ??
      null
    );
  }, prefix);

const dividerNow = async (page) =>
  (await page.getByTestId("side-pane-region-divider").count())
    ? Number(await page.getByTestId("side-pane-region-divider").getAttribute("aria-valuenow"))
    : null;

const layoutOf = async (page) => ({
  dock: await dockOf(page),
  find: await regionOf(page, "find"),
  whiteboard: await regionOf(page, "whiteboard"),
  divider: await dividerNow(page),
});

try {
  await mkdir(output, { recursive: true });
  model = await startFakeModel([]);
  fixture = await createAcpHome(model.port);
  await mkdir(join(fixture.home, ".orvlet/v2"), { recursive: true });
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      voiceWakeWordEnabled: false,
      companionPetEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
      ],
      recentProjects: [fixture.workspace],
    }),
  );
  const head = await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: root });
  report.source = {
    checkoutHead: head.stdout.trim(),
    buildMeta: JSON.parse(
      await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"),
    ),
  };

  await phase("launch");
  ({ app } = await launchDesktop(fixture, "Orvlet two-window acceptance"));
  const first = (await mainWindows(1)).get("first");
  assert.ok(first, "first window");

  await phase("new-window");
  await app.evaluate(({ Menu }) => {
    const visit = (items) => {
      for (const item of items) {
        if (item.label === "New Window") return item;
        const nested = item.submenu ? visit(item.submenu.items) : undefined;
        if (nested) return nested;
      }
      return undefined;
    };
    const item = visit(Menu.getApplicationMenu()?.items ?? []);
    if (!item) throw new Error("File > New Window menu item not found");
    item.click();
  });
  const opened = await waitFor(
    async () => {
      const pages = app.windows().filter((page) => page.url().includes("mainWindowKey="));
      return pages.length ? pages : false;
    },
    "New Window page",
    60_000,
  );
  const secondKey = new URL(opened[0].url()).searchParams.get("mainWindowKey");
  report.windows.secondKey = secondKey;
  const second = opened[0];
  await second.waitForLoadState("domcontentloaded");
  await mainWindows(2);

  // first: dock right (default), lower = [whiteboard], divider up.
  // second: dock left (non-default), lower = [find-in-files], divider down.
  await phase("set-distinct-layouts");
  await ensureSidePaneOpen(first);
  await ensureSidePaneOpen(second);
  report.windows.startDocks = { first: await dockOf(first), second: await dockOf(second) };
  // Second window first, so the first window writes last.
  if ((await dockOf(second)) !== "left") await switchDock(second);
  await waitFor(async () => (await dockOf(second)) === "left", "second window docked left");
  await openTwoTabs(second);
  await moveToLower(second, "[data-side-pane-tab-id*='find']");
  report.windows.secondDivider = await nudge(second, "ArrowDown");
  await delay(1_000);
  if ((await dockOf(first)) !== "right") await switchDock(first);
  await openTwoTabs(first);
  await moveToLower(first, "[data-side-pane-tab-id^='whiteboard']");
  report.windows.firstDivider = await nudge(first, "ArrowUp");
  await delay(1_500);
  report.windows.beforeQuit = {
    first: await layoutOf(first),
    second: await layoutOf(second),
    storage: await storage(first),
  };
  await first.screenshot({ path: join(output, "before-quit-first.png") });
  await second.screenshot({ path: join(output, "before-quit-new-window.png") });

  await phase("quit");
  report.exitCode = await quitDesktop(app);
  app = undefined;

  await phase("relaunch");
  ({ app } = await launchDesktop(fixture, "Orvlet two-window acceptance"));
  const restored = await mainWindows(2);
  const rFirst = restored.get("first");
  const rSecond = restored.get(secondKey);
  assert.ok(rFirst, "first window came back");
  assert.ok(rSecond, `New Window came back with key ${secondKey}`);
  await ensureSidePaneOpen(rFirst);
  await ensureSidePaneOpen(rSecond);
  await delay(2_500);
  const docksAfter = { first: await dockOf(rFirst), second: await dockOf(rSecond) };
  // Visible restore: reopen tabs of both kinds; each window's stored lower kinds place them and
  // its divider shows that window's stored ratio.
  await openTwoTabs(rSecond, ["whiteboard", "find-in-files"]);
  await openTwoTabs(rFirst, ["find-in-files", "whiteboard"]);
  await delay(1_000);
  report.windows.afterRelaunch = {
    keys: [...restored.keys()],
    first: { ...(await layoutOf(rFirst)), dock: docksAfter.first },
    second: { ...(await layoutOf(rSecond)), dock: docksAfter.second },
    storage: await storage(rFirst),
  };
  await rFirst.screenshot({ path: join(output, "after-relaunch-first.png") });
  await rSecond.screenshot({ path: join(output, "after-relaunch-new-window.png") });
  report.exitCode = await quitDesktop(app);
  app = undefined;
  const after = report.windows.afterRelaunch;
  const before = report.windows.beforeQuit;
  report.verdict = {
    firstDock: after.first.dock === before.first.dock,
    secondDock: after.second.dock === before.second.dock,
    firstRegions: after.first.whiteboard === "lower" && after.first.find === "upper",
    secondRegions: after.second.find === "lower" && after.second.whiteboard === "upper",
    firstDivider: after.first.divider === before.first.divider,
    secondDivider: after.second.divider === before.second.divider,
  };
  report.passed = Object.values(report.verdict).every(Boolean);
  await phase(report.passed ? "passed" : "failed-verdict");
  if (!report.passed) process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (app) {
    report.windowUrls = app.windows().map((page) => page.url());
    for (const [index, page] of app.windows().entries()) {
      await page.screenshot({ path: join(output, `failure-${index}.png`) }).catch(() => {});
    }
  }
  await phase("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (app) {
    const pid = app.process().pid;
    await app.close().catch(() => {});
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await model?.close();
  await fixture?.cleanup();
}
