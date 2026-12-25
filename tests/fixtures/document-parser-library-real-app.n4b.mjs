// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2634 real-app acceptance (specs/document-parser-library.md): source-built desktop app on a disposable home and engine.
// Models > Library > Browse lists the document parsers; Install downloads OXR-1.0 from Hugging Face through the engine; once the
// library holds it, Settings > Media > Create offers "Document parser: OXR-1.0 (SoMark) (model library)" and turns the fixture
// page into Markdown with a table in reading order. Before the install the route is absent (control).
// The runtime is the Python add-on: the profile's addon.json points at ORVLET_ADDON_PYTHON (default /opt/anaconda3/bin/python3, whose
// mlx-vlm is too old for OXR); the card says so and offers the add-on's install path, which the fixture approves; the parser then runs
// in Orvlet's managed environment. Neither ORVLET_DOCUMENT_PARSER_PYTHON nor ORVLET_DOCUMENT_PARSER_TOOL is set.
//   ORVLET_TEST_OUT_DIR=<dir> ORVLET_PAGE=<page.png> [ORVLET_ADDON_PYTHON=<python>] node --import tsx <this file>
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR;
const ADDON_PYTHON = process.env.ORVLET_ADDON_PYTHON ?? "/opt/anaconda3/bin/python3";
const PAGE = process.env.ORVLET_PAGE;
assert.ok(output && PAGE, "set ORVLET_TEST_OUT_DIR and ORVLET_PAGE");
await mkdir(output, { recursive: true });
const PARSER = process.env.ORVLET_PARSER ?? "oxr-1-0";
const LABEL = PARSER === "oxr-1-0" ? /Document parser: OXR-1\.0/u : /Document parser: Nemotron 3\.5 Parse/u;

const model = await startFakeModel([{ text: ["Ready."] }]);
const fixture = await createAcpHome(model.port);
await copyFile(PAGE, join(fixture.workspace, "page.png"));
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
  recentProjects: [fixture.workspace],
}));
fixture.env = { ...fixture.env, ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" };
delete fixture.env.ORVLET_DOCUMENT_PARSER_PYTHON;
delete fixture.env.ORVLET_DOCUMENT_PARSER_TOOL;
assert.ok(!process.env.ORVLET_DOCUMENT_PARSER_PYTHON && !process.env.ORVLET_DOCUMENT_PARSER_TOOL, "the overrides must be unset for this proof");
// The profile's Python add-on: the user's own interpreter (Main is the writer of this file in the app; the fixture seeds a saved choice).
await mkdir(join(fixture.home, ".orvlet", "training"), { recursive: true });
await writeFile(join(fixture.home, ".orvlet", "training", "addon.json"), JSON.stringify({ python: ADDON_PYTHON, managed: false }));
const report = { row: 2634, startedAt: new Date().toISOString(), parser: PARSER, checks: [], errors: [] };
const check = (name, detail = {}) => {
  report.checks.push({ name, ...detail });
  console.log(`ok ${name}`);
};
let app;
let page;
let watchdog;
const mainLog = [];
/** Fails fast when the Electron main process dies: Playwright can hang on a lost app, so poll the pid and exit with a receipt. */
function watchApp(electronApp) {
  clearInterval(watchdog);
  const pid = electronApp.process().pid;
  for (const stream of [electronApp.process().stdout, electronApp.process().stderr]) {
    stream?.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) if (line.trim()) mainLog.push(line.slice(0, 300).replace(fixture.home, "<home>"));
      if (mainLog.length > 80) mainLog.splice(0, mainLog.length - 80);
    });
  }
  watchdog = setInterval(() => {
    try {
      process.kill(pid, 0);
    } catch {
      report.errors.push(`The Electron app (pid ${pid}) exited before the run finished.`);
      report.appExited = { pid, mainLogTail: mainLog.slice(-40) };
      report.finishedAt = new Date().toISOString();
      try {
        writeFileSync(join(output, "receipt.json"), JSON.stringify(report, null, 2));
      } catch {}
      console.error(`app exited (pid ${pid}); main log tail:\n${mainLog.slice(-20).join("\n")}`);
      process.exit(3);
    }
  }, 2_000);
  watchdog.unref?.();
}
const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) });
const openMedia = async () => {
  await page.getByTestId("task-settings-button").click();
  const index = page.getByTestId("settings-index-open");
  if (await index.count()) await index.first().click();
  else await page.getByRole("button", { name: /All settings|Find any setting/u }).first().click();
  await page.getByTestId("settings-index-row-media").click();
  await page.getByTestId("media-tab-create").click();
};
const routeNames = async () => {
  await page.getByRole("combobox", { name: "Media route", exact: true }).click();
  const names = await page.getByRole("option").allInnerTexts();
  await page.keyboard.press("Escape");
  return names;
};
const jobsOnDisk = async () => {
  const dir = join(fixture.home, ".orvlet", "media-jobs", "v1");
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"));
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))));
};

try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet document parser library acceptance"));
  watchApp(app);
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.setDefaultTimeout(60_000);

  // Control: before the install the Create tab has no document parser route.
  await openMedia();
  const before = await routeNames().catch(() => []);
  assert.ok(!before.some((name) => LABEL.test(name)), `route before install: ${before.join(" | ")}`);
  check("the Create tab has no document parser route before the install", { routes: before });

  // Library: listed, not installed, then installed from there.
  await page.getByRole("button", { name: "Back to workspace", exact: true }).click().catch(() => undefined);
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "All settings", exact: true }).click();
  await page.getByTestId("settings-index-row-modelLibrary").click();
  await page.getByTestId("model-library-tab-browse").click();
  const row = page.getByTestId(`document-parser-${PARSER}`);
  await row.waitFor();
  assert.equal(await row.getAttribute("data-state"), "not-installed");
  report.listed = await page.getByTestId("document-parsers-card").innerText();
  await shot("1-library-listed");
  check("Models > Browse lists the document parsers, not installed", { text: report.listed.slice(0, 400) });
  await page.getByTestId(`document-parser-install-${PARSER}`).click();
  const accept = page.getByTestId("document-parser-accept-license");
  if (await accept.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
    report.licensePrompt = await page.getByTestId("document-parser-license-prompt").innerText();
    await shot("2a-license-prompt");
    await accept.click();
  }
  await page.waitForTimeout(8_000);
  report.afterClick = {
    error: await page.getByTestId("document-parsers-error").innerText().catch(() => null),
    state: await page.getByTestId(`document-parser-state-${PARSER}`).innerText().catch(() => null),
  };
  await page.getByTestId("model-library-tab-engine").click().catch(() => undefined);
  report.afterClick.engine = (await page.locator("[role=tabpanel], main").last().innerText().catch(() => "")).replace(fixture.home, "<home>").slice(0, 900);
  await shot("2b-engine-tab");
  await page.getByTestId("model-library-tab-browse").click().catch(() => undefined);
  await shot("2-install-started");
  assert.equal(report.afterClick.error, null, `install error: ${report.afterClick.error}`);
  report.polls = [];
  const modelFiles = async () => {
    const { execFile } = await import("node:child_process");
    return await new Promise((resolveFiles) => execFile("find", [fixture.home, "-name", "*.safetensors", "-size", "+1M"], (_e, out) => resolveFiles(String(out).split("\n").filter(Boolean).map((f) => f.replace(fixture.home, "<home>")).slice(0, 8))));
  };
  await waitFor(async () => {
    await page.waitForTimeout(10_000);
    if (report.polls.length % 6 === 0) {
      await page.getByTestId("model-library-tab-downloads").click().catch(() => undefined);
      const downloadsText = await page.locator("main, [role=tabpanel]").last().innerText().catch(() => "");
      report.polls.push({ at: Date.now() - Date.parse(report.startedAt), downloads: downloadsText.replace(fixture.home, "<home>").slice(0, 700), files: await modelFiles() });
      await shot(`poll-${report.polls.length}`).catch(() => undefined);
    } else report.polls.push({ at: Date.now() - Date.parse(report.startedAt) });
    await page.getByTestId("model-library-tab-library").click().catch(() => undefined);
    await page.getByTestId("model-library-tab-browse").click().catch(() => undefined);
    return (await page.getByTestId(`document-parser-${PARSER}`).getAttribute("data-state").catch(() => null)) === "installed";
  }, "the parser is installed in the library", 900_000);
  await shot("3-installed");
  check("Install downloaded the model through the engine and the library now holds it");

  // Runtime: the add-on's interpreter lacks a new enough mlx-vlm; the card says so and installs the add-on's environment on approval.
  const runtime = page.getByTestId("document-parser-runtime");
  await runtime.waitFor();
  await waitFor(async () => (await page.getByTestId("document-parser-runtime-python").innerText().catch(() => "")).includes(ADDON_PYTHON), "the card shows the add-on interpreter", 60_000);
  report.runtimeBefore = { python: await page.getByTestId("document-parser-runtime-python").innerText(), missing: await page.getByTestId("document-parser-runtime-missing").innerText().catch(() => null) };
  assert.match(report.runtimeBefore.missing ?? "", /mlx-vlm .* is too old|missing/u, `runtime message: ${report.runtimeBefore.missing}`);
  await shot("3b-runtime-missing");
  check("the card names what the add-on's Python lacks", report.runtimeBefore);
  await page.getByTestId("document-parser-runtime-install").click();
  await page.getByRole("button", { name: /^Create and install/u }).click();
  await shot("3c-install-approved");
  await waitFor(async () => {
    await page.waitForTimeout(10_000);
    report.runtimePolls = (report.runtimePolls ?? 0) + 1;
    const err = await page.getByTestId("document-parser-runtime-error").innerText().catch(() => null);
    assert.equal(err, null, `runtime install error: ${err}`);
    return (await runtime.getAttribute("data-ready").catch(() => null)) === "true";
  }, "the add-on environment is ready for the document parsers", 2_400_000);
  report.runtimeAfter = await page.getByTestId("document-parser-runtime-python").innerText();
  await shot("3d-runtime-ready");
  check("after approval the add-on's managed environment is installed and the card says Ready", { python: report.runtimeAfter.replace(fixture.home, "<home>") });

  // Create: the installed parser is a route and parses the page.
  // Settings reopens on the Model library page here, so restart the app on the same home (the library keeps the model) and
  // open Media the way the first visit did.
  report.librarySnapshot = (await page.locator("main, [role=tabpanel]").last().innerText().catch(() => "")).replace(fixture.home, "<home>").slice(0, 600);
  clearInterval(watchdog);
  report.firstExit = await quitDesktop(app);
  // Settings remembers the last page in the renderer's storage; clear it so the restarted app opens the full settings index again.
  const { execFile } = await import("node:child_process");
  report.clearedStorage = await new Promise((resolveFind) =>
    execFile("find", [fixture.home, "-maxdepth", "6", "-type", "d", "(", "-name", "Local Storage", "-o", "-name", "Session Storage", "-o", "-name", "IndexedDB", ")", "-exec", "rm", "-rf", "{}", ";", "-print"], (_error, out) =>
      resolveFind(String(out).split("\n").filter(Boolean).map((entry) => entry.replace(fixture.home, "<home>"))),
    ),
  );
  ({ app, page } = await launchDesktop(fixture, "Orvlet document parser library acceptance"));
  watchApp(app);
  page.on("pageerror", (error) => report.errors.push(error.message));
  page.setDefaultTimeout(60_000);
  await openMedia();
  const after = await routeNames();
  const routeName = after.find((name) => LABEL.test(name));
  assert.ok(routeName, `route after install: ${after.join(" | ")}`);
  await page.getByRole("combobox", { name: "Media route", exact: true }).click();
  await page.getByRole("option", { name: routeName }).first().click();
  await page.getByTestId("media-prompt").fill("Convert this page to Markdown, keeping tables.");
  await page.getByTestId("media-reference").fill("page.png");
  await page.getByTestId("media-submit").click();
  let job;
  await waitFor(async () => (job = (await jobsOnDisk())[0]), "the job on disk", 60_000);
  const card = page.locator(`[data-testid="media-job"][data-job-id="${job.jobId}"]`);
  await waitFor(async () => ["succeeded", "failed"].includes(await card.getAttribute("data-job-state").catch(() => "")), "the job settled", 900_000);
  await shot("4-parsed");
  const done = (await jobsOnDisk()).find((j) => j.jobId === job.jobId);
  assert.equal(done.state, "succeeded", done.message);
  const markdown = await readFile(join(fixture.workspace, done.artifacts[0].path), "utf8");
  const order = ["Quarterly Report", "first quarter", "Region", "North", "South", "Results improved"].map((needle) => markdown.indexOf(needle));
  assert.ok(order.every((v) => v >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]), `reading order ${order.join(",")}`);
  assert.match(markdown, /\|\s*Region\s*\|\s*Units\s*\|\s*Revenue\s*\|/u);
  await writeFile(join(output, "page.md"), markdown);
  report.readingOrder = order;
  check("the library-installed parser is a Create route and parsed the page to Markdown with a table in reading order", { route: routeName, order });
  clearInterval(watchdog);
  report.exitCode = await quitDesktop(app);
  app = undefined;
  report.passed = report.errors.length === 0;
} catch (error) {
  report.errors.push(String(error?.stack ?? error));
  process.exitCode = 1;
  if (page) await shot("failure").catch(() => undefined);
} finally {
  if (app) {
    try {
      process.kill(-app.process().pid, "SIGKILL");
    } catch {
      app.process().kill("SIGKILL");
    }
  }
  clearInterval(watchdog);
  report.mainLogTail = mainLog.slice(-40);
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  await model.close();
  process.exit(process.exitCode ?? 0);
}
