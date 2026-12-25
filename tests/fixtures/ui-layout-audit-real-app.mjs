/* eslint-disable max-lines -- Integration 2026-10-14: one opt-in audit script; seeding, capture and report steps share fixture state. */
// Opt-in layout audit of the real source-built desktop app (no acceptance assertions).
// Launches the app on a disposable home with seeded sample data (one project, a few tasks, several
// fixture models on a scripted 127.0.0.1 model), then captures the main screen (empty, with a running
// task, with the side pane open) and every Settings section and sub-tab at 1440x900, 1180x800 and
// 900x700 in light and dark. Each capture is paired with measured DOM checks (overflow, clipping,
// overlap, truncation without a tooltip, oversized controls, alignment, spacing, crowded toolbars).
//
// Run: ORVLET_FIXTURE_OUTPUT=<dir> node --import tsx tests/fixtures/ui-layout-audit-real-app.mjs
// Optional: ORVLET_AUDIT_SECTIONS=general,appearance (subset), ORVLET_AUDIT_SKIP_MAIN=1,
// ORVLET_AUDIT_REPORT=<file name> and ORVLET_AUDIT_DEADLINE_MS (sections after it are listed as skipped).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createRequire } from "node:module";
import { desktopAppPath, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const { _electron } = createRequire(join(desktopAppPath, "package.json"))("playwright-core");
const electronPath = createRequire(join(desktopAppPath, "package.json"))("electron");

/** Source-app launch on the disposable home with a 180 s launch budget. */
async function launchAuditApp(home) {
  const launched = await _electron.launch({
    executablePath: electronPath,
    args: ["--use-mock-keychain", "--disable-gpu", desktopAppPath],
    cwd: desktopAppPath,
    env: {
      ...home.env,
      ORVLET_DESKTOP_HOME_DIR: home.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(home.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(home.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet layout audit ${process.pid}`,
      ORVLET_HOME: join(home.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  app = launched;
  const main = await waitFor(async () => {
    for (const candidate of launched.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "main window", 180_000);
  main.setDefaultTimeout(25_000);
  return { app: launched, page: main };
}

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
const SIZES = [
  [1440, 900],
  [1180, 800],
  [900, 700],
];
const THEMES = ["light", "dark"];
const onlySections = process.env.ORVLET_AUDIT_SECTIONS?.split(",").filter(Boolean);
const startedAt = Date.now();
const deadlineMs = Number(process.env.ORVLET_AUDIT_DEADLINE_MS ?? 1_250_000);
const report = { output, phase: "prepared", captures: [], errors: [], sections: [] };
let app;
let page;
let model;
let fixture;
let browserWindow;

const save = () => writeFile(join(output, process.env.ORVLET_AUDIT_REPORT ?? "audit.json"), JSON.stringify(report, null, 2));

// Measured DOM checks, evaluated in the renderer. `scope` limits which elements are examined.
function domAudit(scopeSelector) {
  const scope = document.querySelector(scopeSelector) ?? document.body;
  const out = {
    viewport: { w: innerWidth, h: innerHeight },
    pageOverflowX: document.documentElement.scrollWidth - innerWidth,
    horizontalScrollers: [],
    clippedX: [],
    clippedY: [],
    truncatedNoTooltip: [],
    oversizedControls: [],
    overlaps: [],
    controlInsets: [],
    unevenGaps: [],
    crowdedRows: [],
    fontSizes: {},
    controlCount: 0,
  };
  const describe = (el) => {
    const id = el.getAttribute("data-testid");
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    const text = (el.innerText || el.textContent || "").trim().replace(/\s+/gu, " ").slice(0, 60);
    const cls = typeof el.className === "string" ? el.className.slice(0, 80) : "";
    return `${el.tagName.toLowerCase()}${id ? `[${id}]` : ""}${label ? ` "${label.slice(0, 40)}"` : ""}${text ? ` {${text}}` : ""}${!id && cls ? ` .${cls}` : ""}`;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return false;
    return !el.closest(".sr-only");
  };
  const all = [...scope.querySelectorAll("*")].filter(visible);
  const CONTROL = 'button, input:not([type="hidden"]), select, textarea, [role="combobox"], [role="switch"], [role="tab"], [role="checkbox"], [role="radio"], a[href]';
  const controls = all.filter((el) => el.matches(CONTROL));
  out.controlCount = controls.length;
  const clipAncestor = (el, axis) => {
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      const o = axis === "x" ? s.overflowX : s.overflowY;
      if (o !== "visible") return { el: p, mode: o };
    }
    return null;
  };
  const seenX = new Set();
  for (const el of all) {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    // font-size census of leaf text
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) {
      out.fontSizes[s.fontSize] = (out.fontSizes[s.fontSize] ?? 0) + 1;
    }
    if ((s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 2) {
      out.horizontalScrollers.push({ el: describe(el), by: el.scrollWidth - el.clientWidth });
    }
    const ax = clipAncestor(el, "x");
    if (ax && !seenX.has(el.parentElement) && ax.mode !== "auto" && ax.mode !== "scroll") {
      const ar = ax.el.getBoundingClientRect();
      if (r.right > ar.right + 2 || r.left < ar.left - 2) {
        seenX.add(el);
        out.clippedX.push({ el: describe(el), by: Math.round(Math.max(r.right - ar.right, ar.left - r.left)), within: describe(ax.el) });
      }
    } else if (seenX.has(el.parentElement)) seenX.add(el);
    const ay = clipAncestor(el, "y");
    if (ay && ay.mode !== "auto" && ay.mode !== "scroll" && el.matches(CONTROL)) {
      const ar = ay.el.getBoundingClientRect();
      if (r.bottom > ar.bottom + 2 || r.top < ar.top - 2) {
        out.clippedY.push({ el: describe(el), by: Math.round(Math.max(r.bottom - ar.bottom, ar.top - r.top)), within: describe(ay.el) });
      }
    }
    const ellipsis = s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1;
    const clamp = s.webkitLineClamp && s.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 1;
    if (ellipsis || clamp) {
      let tip = false;
      for (let p = el, i = 0; p && i < 5; p = p.parentElement, i += 1) {
        if (p.getAttribute("title") || p.getAttribute("aria-describedby") || p.hasAttribute("data-state") || p.getAttribute("data-slot") === "tooltip-trigger") tip = true;
      }
      if (!tip) out.truncatedNoTooltip.push({ el: describe(el), text: (el.textContent || "").trim().slice(0, 80) });
    }
  }
  for (const el of controls) {
    let parent = el.parentElement;
    while (parent && getComputedStyle(parent).display === "contents") parent = parent.parentElement;
    if (!parent) continue;
    const r = el.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    if (r.width > pr.width + 2 || r.right > pr.right + 2 || r.left < pr.left - 2) {
      out.oversizedControls.push({ el: describe(el), w: Math.round(r.width), parentW: Math.round(pr.width), overRight: Math.round(r.right - pr.right) });
    }
  }
  // Overlaps between controls, and between a control and unrelated text.
  const texts = all.filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
  const inter = (a, b) => {
    const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return x > 2 && y > 2 ? x * y : 0;
  };
  const rects = new Map();
  const rectOf = (el) => rects.get(el) ?? (rects.set(el, el.getBoundingClientRect()), rects.get(el));
  const candidates = [...new Set([...controls, ...texts])];
  for (let i = 0; i < controls.length; i += 1) {
    const a = controls[i];
    for (const b of candidates) {
      if (a === b || a.contains(b) || b.contains(a)) continue;
      if (controls.includes(b) && controls.indexOf(b) < i) continue;
      const area = inter(rectOf(a), rectOf(b));
      if (area > 8) out.overlaps.push({ a: describe(a), b: describe(b), area: Math.round(area) });
      if (out.overlaps.length > 60) break;
    }
  }
  // Right inset of trailing row controls (switches, selects) relative to their card.
  for (const el of all.filter((e) => e.matches('[role="switch"], [role="combobox"], [data-slot="select-trigger"]'))) {
    const card = el.closest('[data-slot="card"], .rounded-xl.border');
    if (!card) continue;
    const r = el.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    out.controlInsets.push({ el: describe(el), right: Math.round(cr.right - r.right), left: Math.round(r.left - cr.left), w: Math.round(r.width) });
  }
  // Vertical rhythm: stacked siblings with uneven gaps.
  for (const el of all) {
    const kids = [...el.children].filter(visible);
    if (kids.length < 3) continue;
    const rs = kids.map((k) => k.getBoundingClientRect());
    let stacked = true;
    const gaps = [];
    for (let i = 1; i < rs.length; i += 1) {
      if (rs[i].top < rs[i - 1].bottom - 1 || Math.abs(rs[i].left - rs[0].left) > 2) { stacked = false; break; }
      gaps.push(Math.round(rs[i].top - rs[i - 1].bottom));
    }
    if (!stacked) continue;
    const distinct = [...new Set(gaps)];
    if (distinct.length > 1 && Math.max(...gaps) - Math.min(...gaps) > 4 && Math.max(...gaps) >= 12) {
      out.unevenGaps.push({ el: describe(el), gaps });
    }
  }
  // Horizontal rows with many controls.
  for (const el of all) {
    const s = getComputedStyle(el);
    if (!s.display.includes("flex") || s.flexDirection !== "row") continue;
    const kids = [...el.children].filter(visible);
    const btns = kids.filter((k) => k.matches(CONTROL) || k.querySelector(CONTROL));
    if (btns.length < 5) continue;
    const rs = btns.map((k) => k.getBoundingClientRect());
    let minGap = Infinity;
    for (let i = 1; i < rs.length; i += 1) if (Math.abs(rs[i].top - rs[i - 1].top) < 4) minGap = Math.min(minGap, rs[i].left - rs[i - 1].right);
    const wraps = new Set(rs.map((r) => Math.round(r.top / 4))).size > 1;
    out.crowdedRows.push({ el: describe(el), controls: btns.length, minGap: Number.isFinite(minGap) ? Math.round(minGap) : null, wraps, overflow: el.scrollWidth - el.clientWidth });
  }
  for (const key of Object.keys(out)) if (Array.isArray(out[key]) && out[key].length > 80) out[key] = out[key].slice(0, 80);
  return out;
}

// Visible controls in each main-screen region, by accessible name.
function regionControls() {
  const regions = {
    sidebar: '[data-testid="sidebar"]',
    header: '[data-testid="workspace-header"]',
    composer: '[data-testid="v4-composer"]',
  };
  const out = {};
  for (const [name, sel] of Object.entries(regions)) {
    const root = document.querySelector(sel);
    if (!root) { out[name] = null; continue; }
    const items = [...root.querySelectorAll('button, [role="combobox"], [role="switch"], a[href], input')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== "hidden";
    });
    const r = root.getBoundingClientRect();
    out[name] = { count: items.length, rect: { w: Math.round(r.width), h: Math.round(r.height) }, labels: items.map((el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || "").trim().replace(/\s+/gu, " ").slice(0, 40)) };
  }
  return out;
}

async function setSize(w, h) {
  await browserWindow.evaluate((win, [width, height]) => win.setSize(width, height), [w, h]);
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const iw = await page.evaluate(() => innerWidth);
    if (Math.abs(iw - w) < 40) break;
    await delay(100);
  }
  await delay(350);
}

async function setTheme(theme) {
  // The renderer follows prefers-color-scheme while the theme preference is "system".
  await page.emulateMedia({ colorScheme: theme });
  await app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
  }, theme).catch(() => {});
  const isDark = () => page.evaluate(() => document.documentElement.classList.contains("dark"));
  const end = Date.now() + 5_000;
  while (Date.now() < end && (await isDark()) !== (theme === "dark")) await delay(100);
  if ((await isDark()) !== (theme === "dark")) {
    throw new Error(`theme did not switch to ${theme}`);
  }
  await delay(250);
}

async function capture(name, scope, { pages = false, extra } = {}) {
  for (const [w, h] of SIZES) {
    await setSize(w, h);
    for (const theme of THEMES) {
      await setTheme(theme);
      await page.mouse.move(w - 3, 3).catch(() => {});
      const file = `${name}__${w}x${h}__${theme}.png`;
      await page.screenshot({ path: join(output, file) });
      const entry = { name, size: `${w}x${h}`, theme, file, darkClass: await page.evaluate(() => document.documentElement.classList.contains("dark")) };
      if (theme === "light") {
        entry.dom = await page.evaluate(domAudit, scope);
        if (extra) entry.extra = await page.evaluate(extra);
      }
      // Scrolled pages of long Settings content, at the middle size only.
      if (pages && w === 1180) {
        const info = await page.evaluate(() => {
          const main = document.querySelector('[data-testid="settings-page"] main');
          return main ? { sh: main.scrollHeight, ch: main.clientHeight } : null;
        });
        entry.scrollHeight = info?.sh;
        if (info && info.sh > info.ch + 20) {
          const step = info.ch - 60;
          let index = 2;
          for (let top = step; top < info.sh - 40 && index <= 8; top += step, index += 1) {
            await page.evaluate((t) => {
              document.querySelector('[data-testid="settings-page"] main').scrollTop = t;
            }, top);
            await delay(150);
            const pfile = `${name}__${w}x${h}__${theme}__p${index}.png`;
            await page.screenshot({ path: join(output, pfile) });
            (entry.pages ??= []).push(pfile);
          }
          await page.evaluate(() => {
            document.querySelector('[data-testid="settings-page"] main').scrollTop = 0;
          });
          await delay(100);
        }
      }
      report.captures.push(entry);
    }
  }
  await save();
}

async function sendTask(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await composer.press("Escape").catch(() => {});
  await page.getByTestId("v4-composer-send").click();
}

async function newTask() {
  const button = page.getByTestId("conversation-new-task").filter({ visible: true }).first();
  if (await button.count()) await button.click();
  else await page.keyboard.press("Meta+n");
  await page.getByTestId("v4-composer-input").waitFor();
  await delay(500);
}

const safe = (value) => value.replace(/[^a-z0-9-]+/giu, "-").replace(/^-|-$/gu, "").toLowerCase();

async function visibleTabs() {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="settings-page"] main [role="tab"]')]
      .filter((el) => el.getBoundingClientRect().width > 1)
      .map((el, index) => ({ index, label: (el.textContent || "").trim(), selected: el.getAttribute("aria-selected") === "true" || el.getAttribute("data-state") === "active" })),
  );
}

async function clickTab(label) {
  const tab = page.locator('[data-testid="settings-page"] main [role="tab"]').filter({ hasText: label }).filter({ visible: true }).first();
  await tab.click();
  await delay(700);
}

try {
  await mkdir(output, { recursive: true });
  model = await startFakeModel([], {
    respond(body) {
      const sent = JSON.stringify(body.messages ?? []);
      if (sent.includes("LONGRUN")) return { stall: true };
      return { text: ["I read the project. The parser lives in `src/parser.ts`; it tokenizes input lines and builds a small syntax tree. ", "Tests are in `test/parser.test.ts` and all pass."] };
    },
  });
  fixture = await createAcpHome(model.port, undefined, {
    extraModelIds: ["fixture-coder-7b", "fixture-reasoning-32b", "fixture-vision-small", "fixture-long-context-model-with-a-long-identifier-128k"],
  });
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  const workspace = fixture.workspace;
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, "test"), { recursive: true });
  await writeFile(join(workspace, "README.md"), "# Sample parser project\n\nA disposable project for the layout audit.\n");
  await writeFile(join(workspace, "src", "parser.ts"), "export function parse(line: string) {\n  return line.split(/\\s+/u);\n}\n");
  await writeFile(join(workspace, "test", "parser.test.ts"), "import { parse } from '../src/parser';\n");
  await writeFile(join(workspace, "package.json"), JSON.stringify({ name: "sample-parser", private: true, scripts: { test: "node -e 0" } }));
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      voiceInputEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
      recentProjects: [workspace],
    }),
  );

  report.phase = "launch";
  await save();
  ({ app, page } = await launchAuditApp(fixture));
  browserWindow = await app.browserWindow(page);
  await page.getByTestId(`workspace-item-${workspace}`).waitFor({ timeout: 30_000 });
  await page.getByTestId(`workspace-item-${workspace}`).click();
  await delay(1_000);

  if (!process.env.ORVLET_AUDIT_SKIP_MAIN) try {
    report.phase = "main-empty";
    await capture("main-01-empty", "body", { extra: regionControls });

    report.phase = "main-tasks";
    await sendTask("Summarize what the parser in this project does.");
    await page.getByText("Tests are in", { exact: false }).first().waitFor({ timeout: 60_000 }).catch((e) => report.errors.push(`task1: ${e.message}`));
    await newTask();
    await sendTask("List the test files and what each one covers.");
    await page.getByText("Tests are in", { exact: false }).first().waitFor({ timeout: 60_000 }).catch((e) => report.errors.push(`task2: ${e.message}`));
    await delay(1_000);
    await capture("main-02-completed-task", "body", { extra: regionControls });
    await newTask();
    await sendTask("LONGRUN Refactor the parser into a tokenizer and a tree builder, then run the tests.");
    await page.getByText("Working", { exact: false }).first().waitFor({ timeout: 60_000 }).catch((e) => report.errors.push(`running: ${e.message}`));
    await delay(1_500);
    await capture("main-03-running-task", "body", { extra: regionControls });

    report.phase = "main-side-pane";
    await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click();
    await delay(1_200);
    await capture("main-04-side-pane-open", "body", { extra: regionControls });
    await setSize(1440, 900);
    const files = page.locator('[data-side-pane-open-tab-item="files"]').filter({ visible: true }).first();
    if (await files.count()) {
      await files.click({ timeout: 10_000 }).catch(async (e) => {
        report.errors.push(`side-pane files click: ${e.message.split("\n")[0]}`);
        await files.evaluate((el) => el.click());
      });
      await delay(1_500);
      await capture("main-05-side-pane-files", "body", { extra: regionControls });
    }
    await page.getByTestId("side-pane-toggle").filter({ visible: true }).first().click().catch(() => {});
    await delay(600);
  } catch (error) {
    report.errors.push(`main (${report.phase}): ${error.message.split("\n")[0]}`);
    await page.keyboard.press("Escape").catch(() => {});
  }

  report.phase = "settings";
  await setSize(1440, 900);
  // The toolbar Files button switches the sidebar to a file browser; return to the task list first.
  const backToTasks = page.getByRole("button", { name: "Back to tasks" }).filter({ visible: true }).first();
  if (await backToTasks.count()) await backToTasks.click().catch(() => {});
  await delay(500);
  await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
  await page.getByTestId("settings-page").waitFor({ timeout: 30_000 });
  const navIds = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid^="settings-section-nav-"]')].map((el) => ({
      id: el.getAttribute("data-testid").slice("settings-section-nav-".length),
      label: (el.textContent || "").trim(),
      group: el.closest('[role="group"]')?.getAttribute("aria-labelledby") ?? "",
    })),
  );
  report.navigation = navIds;
  await save();
  let index = 0;
  for (const { id, label } of navIds) {
    index += 1;
    if (onlySections && !onlySections.includes(id)) continue;
    // Stop cleanly before the outer lane timeout so teardown always runs.
    if (Date.now() - startedAt > deadlineMs) {
      report.skipped = [...(report.skipped ?? []), id];
      continue;
    }
    const prefix = `settings-${String(index).padStart(2, "0")}-${safe(id)}`;
    report.phase = `settings:${id}`;
    try {
      await setSize(1440, 900);
      await page.getByTestId(`settings-section-nav-${id}`).click();
      await page.waitForFunction((section) => document.querySelector('[data-testid="settings-page"]')?.getAttribute("data-active-section") === section, id, { timeout: 10_000 });
      await delay(1_200);
      const tabs = await visibleTabs();
      report.sections.push({ id, label, tabs });
      await capture(prefix, '[data-testid="settings-page"]', { pages: true });
      for (const tab of tabs.filter((t) => !t.selected)) {
        await setSize(1440, 900);
        await clickTab(tab.label);
        const tabPrefix = `${prefix}--${safe(tab.label)}`;
        await capture(tabPrefix, '[data-testid="settings-page"]', { pages: true });
        // One nested level of tabs that appear only inside this tab.
        const nested = (await visibleTabs()).filter((t) => !tabs.some((p) => p.label === t.label));
        for (const inner of nested.filter((t) => !t.selected)) {
          await setSize(1440, 900);
          await clickTab(inner.label);
          await capture(`${tabPrefix}--${safe(inner.label)}`, '[data-testid="settings-page"]', { pages: true });
        }
        if (nested.length) report.sections.at(-1).nested = { ...report.sections.at(-1).nested, [tab.label]: nested };
      }
      const first = tabs.find((t) => t.selected);
      if (first) await clickTab(first.label).catch(() => {});
    } catch (error) {
      report.errors.push(`${id}: ${error.message.split("\n")[0]}`);
      await page.keyboard.press("Escape").catch(() => {});
    }
    await save();
  }
  report.phase = "done";
} catch (error) {
  report.errors.push(`fatal: ${error.stack ?? error}`);
  if (page) await page.screenshot({ path: join(output, "fatal.png") }).catch(() => {});
} finally {
  await save();
  if (app) {
    await Promise.race([quitDesktop(app).catch(() => {}), delay(20_000)]);
    try {
      app.process().kill("SIGKILL");
    } catch {}
  }
  await model?.close().catch(() => {});
  await fixture?.cleanup().catch(() => {});
}
