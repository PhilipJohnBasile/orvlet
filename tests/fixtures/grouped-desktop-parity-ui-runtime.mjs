import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  createBrowserGuestFinder,
  observeBrowserWebviewMounts,
  readGuestLifecycleProbe,
  recordBrowserRendererConsole,
} from "./grouped-desktop-parity-ui-browser-diagnostics.mjs";

const execFileAsync = promisify(execFile);

export function createGroupedDesktopRuntime(context) {
  const state = {
    app: undefined,
    appPid: undefined,
    browserGuestId: undefined,
    buildProvenance: undefined,
    overlayPage: undefined,
    page: undefined,
    pageErrors: [],
    rendererBrowserDiagnostics: [],
    browserGuestObservations: [],
    rendererNavigations: [],
    startupCapture: undefined,
    viewerGuestId: undefined,
    viewerGuestUrl: undefined,
  };
  const desktopAppPath =
    process.env.ORVLET_GROUPED_DESKTOP_APP_DIR || context.defaultDesktopAppPath;
  const require = createRequire(join(context.root, "packages/desktop/package.json"));
  const { _electron } = require("playwright-core");
  const attachedWindows = new WeakSet();
  function killAppProcessGroup() {
    if (!state.appPid) return;
    try {
      process.kill(-state.appPid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") {
        try {
          process.kill(state.appPid, "SIGKILL");
        } catch {}
      }
    }
  }

  function attachRendererDiagnostics(window) {
    if (attachedWindows.has(window)) return;
    attachedWindows.add(window);
    window.on("framenavigated", (frame) => {
      if (frame === window.mainFrame()) {
        state.rendererNavigations.push({ at: new Date().toISOString(), url: frame.url() });
      }
    });
    window.on("pageerror", (error) => state.pageErrors.push(error.message));
    window.on("console", (message) => {
      const text = message.text();
      if (message.type() === "error") state.pageErrors.push(`console: ${text}`);
      recordBrowserRendererConsole(state, message);
    });
  }

  const runtime = {
    ...context,
    desktopAppPath,
    killAppProcessGroup,
    get app() {
      return state.app;
    },
    set app(value) {
      state.app = value;
    },
    get appPid() {
      return state.appPid;
    },
    set appPid(value) {
      state.appPid = value;
    },
    get browserGuestId() {
      return state.browserGuestId;
    },
    set browserGuestId(value) {
      state.browserGuestId = value;
    },
    get buildProvenance() {
      return state.buildProvenance;
    },
    get overlayPage() {
      return state.overlayPage;
    },
    set overlayPage(value) {
      state.overlayPage = value;
    },
    get page() {
      return state.page;
    },
    set page(value) {
      state.page = value;
    },
    get pageErrors() {
      return state.pageErrors;
    },
    get startupCapture() {
      return state.startupCapture;
    },
    get viewerGuestId() {
      return state.viewerGuestId;
    },
    set viewerGuestId(value) {
      state.viewerGuestId = value;
    },
    get viewerGuestUrl() {
      return state.viewerGuestUrl;
    },
    set viewerGuestUrl(value) {
      state.viewerGuestUrl = value;
    },
    async waitFor(read, label, timeoutMs = 30_000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const value = await read();
        if (value) return value;
        await delay(100);
      }
      throw new Error(`Timed out waiting for ${label}`);
    },
    async writeReceipt(name, value) {
      await context.writeReceipt(name, value);
    },
    async phase(name) {
      context.report.phase = name;
      await context.writeReceipt("run", context.report);
    },
    async send(text) {
      const composer = state.page.getByTestId("v4-composer-input");
      await composer.click();
      await composer.fill(text);
      await state.page.getByTestId("v4-composer-send").click();
    },
    async readBuildProvenance() {
      const buildMeta = JSON.parse(
        await context.readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"),
      );
      const head = (
        await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: context.root })
      ).stdout.trim();
      const builtCommit = (
        await execFileAsync(
          "git",
          ["rev-parse", "--verify", `${buildMeta.buildCommitId}^{commit}`],
          { cwd: context.root },
        )
      ).stdout.trim();
      assert.equal(builtCommit.slice(0, 8), buildMeta.buildCommitId);
      await execFileAsync("git", ["merge-base", "--is-ancestor", builtCommit, head], {
        cwd: context.root,
      });
      state.buildProvenance = {
        buildCommitId: buildMeta.buildCommitId,
        builtCommit,
        checkoutHead: head,
        packaged: false,
        guardedSourcePaths: context.viewerGuardPaths,
        acceptanceSourcePaths: context.acceptanceSourcePaths,
      };
      return state.buildProvenance;
    },
    appLogTail: () => state.startupCapture?.readAppLogTail(),
    async launchApp() {
      await runtime.readBuildProvenance();
      const realDirectory = await context.realpath(context.directory);
      state.app = await _electron.launch({
        executablePath: context.startupDiagnostic.executablePath,
        args: ["--use-mock-keychain", "--disable-gpu", desktopAppPath],
        cwd: desktopAppPath,
        env: {
          ...context.fixture.env,
          ORVLET_DESKTOP_HOME_DIR: context.directory,
          ORVLET_DESKTOP_USER_DATA_DIR: join(realDirectory, "electron-profile"),
          ORVLET_DESKTOP_SESSION_DATA_DIR: join(realDirectory, "electron-session"),
          ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet grouped acceptance ${process.pid}`,
          ORVLET_HOME: join(context.directory, ".orvlet"),
          ...context.startupDiagnostic.environment,
          LANG: "en_US.UTF-8",
          LC_ALL: "en_US.UTF-8",
        },
        timeout: 60_000,
      });
      state.appPid = state.app.process().pid;
      state.startupCapture = context.startupDiagnostic.attach(state.app);
      await state.app.firstWindow({ timeout: 45_000 });
      try {
        await runtime.waitFor(
          async () => {
            for (const candidate of await state.app.windows()) {
              attachRendererDiagnostics(candidate);
              if (await candidate.getByTestId("v4-composer-input").count()) {
                state.page = candidate;
                return true;
              }
              if (
                await candidate.getByRole("heading", { name: "The app ran into a problem" }).count()
              ) {
                const detailsSummary = candidate.locator("details > summary").first();
                if (await detailsSummary.count()) await detailsSummary.click();
                state.page = candidate;
                context.report.rendererBoundary = await candidate
                  .getByRole("alert")
                  .innerText()
                  .catch((readError) => String(readError));
                throw new Error("Main workspace rendered the app error boundary");
              }
            }
            return false;
          },
          "main workspace window",
          45_000,
        );
      } catch (error) {
        const windows = await state.app.windows();
        state.page = windows[0];
        context.report.rendererDiagnostics = await Promise.all(
          windows.map(async (window, index) => ({
            title: await window.title().catch(() => "<unavailable>"),
            url: window.url(),
            bodyText: await window
              .locator("body")
              .innerText()
              .catch((readError) => String(readError)),
            readyState: await window
              .evaluate(() => document.readyState)
              .catch(() => "<unavailable>"),
            screenshot: join(context.output, `startup-window-${index}.png`),
          })),
        );
        context.report.pageErrors = [...state.pageErrors];
        for (const [index, window] of windows.entries()) {
          await window
            .screenshot({ path: join(context.output, `startup-window-${index}.png`) })
            .catch(() => {});
        }
        throw error;
      }
      state.page.setDefaultTimeout(25_000);
      await state.page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
    },
    async guest(id, code) {
      return state.app.evaluate(
        ({ webContents }, payload) => {
          const contents = webContents.fromId(payload.id);
          if (!contents || contents.isDestroyed()) throw new Error("acceptance guest is gone");
          return contents.executeJavaScript(payload.code);
        },
        { id, code },
      );
    },
    async visibleWindowWith(testId, label) {
      return runtime.waitFor(async () => {
        for (const candidate of await state.app.windows()) {
          attachRendererDiagnostics(candidate);
          if (await candidate.getByTestId(testId).count()) return candidate;
        }
        return false;
      }, label);
    },
    async ensureSidePaneOpen() {
      const toggle = state.page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
      await toggle.waitFor();
      if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand")) {
        await toggle.click();
      }
      await runtime.waitFor(
        async () =>
          (await state.page.locator("[data-side-pane-tabs-viewport]").isVisible()) ||
          (await state.page.locator("[data-side-pane-open-tab-item]").first().isVisible()),
        "side pane surface",
        20_000,
      );
    },
    async addSidePaneTab(kind) {
      if (kind === "browser") await observeBrowserWebviewMounts(state.page);
      const trigger = state.page
        .locator("[data-side-pane-add-tab-trigger]")
        .filter({ visible: true })
        .first();
      if (await trigger.isVisible().catch(() => false)) {
        await trigger.click();
        await state.page.locator(`[data-side-pane-add-item="${kind}"]`).click();
      } else {
        await state.page.locator(`[data-side-pane-open-tab-item="${kind}"]`).click();
      }
    },
    async tabLayout() {
      return state.page.locator("[data-side-pane-tab-id]").evaluateAll((tabs) =>
        tabs
          .filter((tab) => tab.getClientRects().length > 0)
          .map((tab) => ({
            id: tab.dataset.sidePaneTabId,
            title: (tab.textContent ?? "").trim(),
            region:
              tab.closest("[data-side-pane-region-drop]")?.dataset.sidePaneRegionDrop ?? "upper",
            active: tab.dataset.active !== undefined,
          })),
      );
    },
    async layoutStorage() {
      return state.page.evaluate(() => ({
        regionLayout: localStorage.getItem("orvlet-side-pane-regions:v1"),
        windowLayouts: localStorage.getItem("orvlet-side-pane-window-layouts:v1"),
      }));
    },
    async dockValue() {
      return state.page
        .locator("[data-workspace-body-panel-group]")
        .getAttribute("data-side-pane-dock");
    },
    async switchDock() {
      await state.page.keyboard.press("Meta+k");
      const search = state.page.getByPlaceholder("Search actions, tasks, or files");
      await search.waitFor({ timeout: 10_000 });
      await search.fill("Move side pane to the other side");
      await state.page.getByText("Move side pane to the other side", { exact: true }).click();
      await runtime.waitFor(async () => (await runtime.dockValue()) !== null, "docked layout");
    },
    async closeApp() {
      if (!state.app) return;
      const child = state.app.process();
      void state.app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
      await runtime.waitFor(
        () => child.exitCode !== null || child.signalCode !== null,
        "Electron exit",
        30_000,
      );
      assert.equal(child.exitCode, 0, "unpackaged Electron exits cleanly");
      killAppProcessGroup();
      state.app = undefined;
      state.appPid = undefined;
      state.page = undefined;
      state.overlayPage = undefined;
    },
    async recordFailure(error) {
      if (state.app) {
        context.report.electronDiagnostics = await Promise.race([
          state.app
            .evaluate(({ app: electronApp, BrowserWindow }) => ({
              ready: electronApp.isReady(),
              appPath: electronApp.getAppPath(),
              windows: BrowserWindow.getAllWindows().map((window) => ({
                title: window.getTitle(),
                visible: window.isVisible(),
                destroyed: window.isDestroyed(),
              })),
            }))
            .catch((diagnosticError) => ({ error: String(diagnosticError) })),
          delay(5_000).then(() => ({ timedOut: true })),
        ]);
        context.report.electronProcess = {
          exitCode: state.app.process().exitCode,
          signalCode: state.app.process().signalCode,
        };
        context.report.startupCapture = state.startupCapture?.output;
        context.report.unhandledRejectionProbe =
          await state.startupCapture?.readUnhandledRejections();
        context.report.startupLogTail = await state.startupCapture?.readAppLogTail();
      }
      context.report.pageErrors = [...state.pageErrors];
      context.report.rendererBrowserDiagnostics = [...state.rendererBrowserDiagnostics];
      context.report.browserGuestObservations = [...state.browserGuestObservations];
      context.report.rendererNavigations = [...state.rendererNavigations];
      context.report.browserDiagnostics = {
        failure: context.flow.browserFailure,
        step: context.flow.browserStep,
        observations: context.flow.browserObservations,
      };
      if (state.app) context.report.guestLifecycle = await readGuestLifecycleProbe(state.app);
      context.report.failure =
        error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      if (state.page)
        await state.page
          .screenshot({ path: join(context.output, "failure-main.png") })
          .catch(() => {});
      if (state.overlayPage)
        await state.overlayPage
          .screenshot({ path: join(context.output, "failure-overlay.png") })
          .catch(() => {});
      await runtime.writeReceipt("run", context.report);
    },
    async cleanup() {
      if (state.app) await runtime.closeApp().catch(() => killAppProcessGroup());
      process.removeListener("exit", killAppProcessGroup);
    },
  };
  runtime.findGuest = createBrowserGuestFinder({ state, waitFor: runtime.waitFor });
  process.once("exit", killAppProcessGroup);
  return runtime;
}
