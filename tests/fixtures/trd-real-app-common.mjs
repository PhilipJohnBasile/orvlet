// Shared setup of the lane-trD real-app fixtures (ThinkRail rows, 2026-10-26): a disposable profile, one
// scripted loopback model (no live model, no credentials) and the source Electron app. Each fixture imports
// `runRealApp` and supplies the files, settings, model script and the checks.
// Run via the machine lane: lane.sh app trD -- timeout 900 node --import tsx tests/fixtures/<fixture>.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { packagedPinFromEnv } from "./w35-packaged.mjs";
import "./app-tree-guard.mjs";

process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";

export { approveOnceIfAsked, assert, join, readFile, textOf, waitFor, writeFile };

/** Sends a composer message and waits for the scripted answer text to appear. */
export async function sendMessage(page, text, answer, timeout = 90_000) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  if (answer) await waitFor(async () => (await page.getByText(answer, { exact: true }).count()) > 0, `the answer "${answer}"`, timeout);
}

export async function runRealApp({ name, scope, files = {}, settings = {}, script = [{ text: ["Done."] }], modelProperties = { contextWindow: 200_000, promptProfile: "full" }, modelOptionSpecs, extraModelIds, extraModelProperties, extraModelOptionSpecs, beforeLaunch, prepareDevelopmentApp, respond, modelOptions = {}, allowGpu = false, extraArgs = [], packagedExecutable: requestedPackage, packagedArgs: requestedArgs, onApp, run }) {
  // ORVLET_PACKAGED_EXECUTABLE runs any fixture against a packaged app instead of the source build.
  const packagedExecutable = requestedPackage ?? (await packagedPinFromEnv());
  const packagedArgs = requestedArgs ?? ["--use-mock-keychain", ...(allowGpu ? [] : ["--disable-gpu"]), ...extraArgs];
  const model = await startFakeModel(script, { ...(respond ? { respond } : {}), ...modelOptions });
  const fixture = await createAcpHome(model.port, undefined, { modelProperties, ...(modelOptionSpecs ? { modelOptionSpecs } : {}), ...(extraModelIds ? { extraModelIds } : {}), ...(extraModelProperties ? { extraModelProperties } : {}), ...(extraModelOptionSpecs ? { extraModelOptionSpecs } : {}) });
  const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
  await mkdir(directory, { recursive: true });
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  if (beforeLaunch) await beforeLaunch(fixture);
  const ws = fixture.workspace;
  for (const [path, content] of Object.entries(files)) {
    const target = path.startsWith("~/") ? join(fixture.home, path.slice(2)) : join(ws, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  // `settings` may be a function of the fixture, so a fixture can name a second project folder
  // (rows 2215, 2242 need two projects in the sidebar) without knowing the disposable home first.
  const resolvedSettings = typeof settings === "function" ? settings(fixture) : settings;
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      voiceInputEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      themePreference: "orvlet-light",
      lastWorkspaceSession: [{ kind: "local", workspacePath: ws, workspacePurpose: "project" }],
      recentProjects: [ws],
      ...resolvedSettings,
    }),
  );
  const report = {
    directory,
    scope,
    home: fixture.home,
    build: packagedExecutable ? null : JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
    checks: [],
    errors: [],
    passed: false,
  };
  const save = () => writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  const check = async (checkName, detail) => {
    report.checks.push(detail === undefined ? { name: checkName } : { name: checkName, ...detail });
    console.log(`[${name}] OK ${checkName}`);
    await save();
  };
  let app;
  let page;
  try {
    const developmentAppPath = !packagedExecutable && prepareDevelopmentApp
      ? await prepareDevelopmentApp(fixture, desktopAppPath) : undefined;
    ({ app, page } = await launchDesktop(fixture, `Orvlet ${name}`, {
      onApp: (started) => { app = started; onApp?.(started, report); },
      allowGpu, extraArgs, developmentAppPath, ...(packagedExecutable ? { packagedExecutable, packagedArgs } : {}),
    }));
    if (packagedExecutable) {
      report.executableSha256 = packagedExecutable.sha256;
      report.build = await app.evaluate(async ({ app }) => {
        const fs = process.getBuiltinModule("node:fs/promises");
        const path = process.getBuiltinModule("node:path");
        return JSON.parse(await fs.readFile(path.join(app.getAppPath(), "out/metadata/build-meta.json"), "utf8"));
      });
    }
    page.on("pageerror", (error) => report.errors.push(error.message));
    const shot = (shotName) => page.screenshot({ path: join(directory, `${shotName}.png`), timeout: 10_000 });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1500, 1000));
    await run({ app, page, ws, fixture, model, check, shot, directory, report });
    assert.deepEqual(report.errors, [], "no page errors");
    report.passed = true;
    await save();
    console.log(`[${name}] PASSED`);
  } catch (error) {
    report.errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
    await save();
    if (page) await page.screenshot({ path: join(directory, "failure.png"), timeout: 10_000 }).catch(() => {});
    throw error;
  } finally {
    if (app) await quitDesktop(app).catch(() => {});
    // Bounded: an open keep-alive connection must not hold the app slot after a failed step.
    await Promise.race([model.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    await fixture.cleanup?.().catch(() => {});
  }
}
