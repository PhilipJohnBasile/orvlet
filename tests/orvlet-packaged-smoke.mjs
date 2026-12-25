import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const LOCAL_ONLY_SCHEMES = new Set([
  "file:",
  "data:",
  "blob:",
  "about:",
  "devtools:",
  "chrome-extension:",
  "orvlet:",
  "app:",
  "javascript:",
]);
const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);
const RETIRED_VENDOR_URL = /(?:^|[./])(?:z\.ai|bigmodel\.cn|zhipuai\.cn|zhipu\.cn)(?:[/:]|$)/i;

/** True when a URL stays strictly local or loopback and never targets an external host. */
export function isAllowedOfflineUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (LOCAL_ONLY_SCHEMES.has(protocol)) return true;
  if (!NETWORK_SCHEMES.has(protocol)) return false;
  const host = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "127.0.0.1" ||
    /^127(?:\.\d{1,3}){3}$/u.test(host) ||
    host.endsWith(".localhost")
  );
}

async function readSandboxReceipt() {
  const receiptPath = process.env.ORVLET_EGRESS_SANDBOX_RECEIPT?.trim();
  const profilePath = process.env.ORVLET_EGRESS_SANDBOX_PROFILE?.trim() || null;
  if (!receiptPath) {
    return {
      enforced: false,
      profilePath,
      probeReceiptPath: null,
      probeReceipt: null,
      note: "No ORVLET_EGRESS_SANDBOX_RECEIPT supplied; process-level egress sandbox evidence is separate",
    };
  }
  const probeReceipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(probeReceipt.loopbackV4, true, "sandbox pre-launch probe must confirm IPv4 loopback works");
  assert.equal(probeReceipt.loopbackV6, true, "sandbox pre-launch probe must confirm IPv6 loopback works");
  assert.equal(probeReceipt.externalIpBlocked, true, "sandbox pre-launch probe must confirm external IP egress is blocked");
  assert.equal(probeReceipt.externalDnsBlocked, true, "sandbox pre-launch probe must confirm external DNS is blocked");
  return {
    enforced: true,
    profilePath,
    probeReceiptPath: receiptPath,
    probeReceipt,
  };
}

async function runPackagedSmoke() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const require = createRequire(join(root, "packages/desktop/package.json"));
  const { _electron: electron } = require("playwright-core");
  const executablePath = process.env.ORVLET_PACKAGED_EXECUTABLE;
  assert.ok(executablePath, "ORVLET_PACKAGED_EXECUTABLE must identify the real packaged application");
  const output = resolve(process.env.ORVLET_SMOKE_OUTPUT || "/tmp/orvlet-packaged-evidence");
  const home = join(output, "isolated-home");
  const orvletHome = join(home, ".orvlet");
  const sessionDbPath = join(orvletHome, "cli", "db", "db.sqlite");
  const project = join(home, "offline-project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "# Offline project\nA persistence test fixture.\n");
  const events = [];
  const processSandbox = await readSandboxReceipt();
  const report = {
    executablePath,
    sourceCommit: process.env.ORVLET_SOURCE_COMMIT,
    networkIsolation: {
      processSandbox,
      rendererAndSessionMonitoring: {
        attachedBeforeFirstWindow: true,
        totalObservedRequests: 0,
        nonLoopbackRequestCount: 0,
        vendorRequestCount: 0,
      },
    },
    assertions: [],
    failures: [],
    launches: [],
  };
  if (processSandbox.enforced) {
    report.assertions.push(
      "Verified process-level macOS sandbox-exec egress boundary receipt (external IP and DNS blocked, loopback permitted)",
    );
  }
  const secretEnvName = /(?:API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !secretEnvName.test(name)),
  );
  const env = {
    ...inheritedEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_DESKTOP_USER_DATA_DIR: join(home, ".config/Orvlet"),
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, ".config/Orvlet/session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet QA ${process.pid}`,
    ORVLET_HOME: orvletHome,
    // The CLI session store has its own configurable path. Set it explicitly because GUI launchers
    // may not preserve HOME in every child process even when Electron's other data paths are isolated.
    ORVLET_SESSION_DB_PATH: sessionDbPath,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;

  let app;
  let currentLabel = "startup";

  async function drainSessionRequests(targetApp, label) {
    if (!targetApp) return;
    const captured = await targetApp
      .evaluate(() => {
        const list = Array.isArray(globalThis.__orvletSessionRequests)
          ? globalThis.__orvletSessionRequests.splice(0)
          : [];
        return list;
      })
      .catch(() => []);
    for (const item of captured) {
      events.push({ label, stream: "session-webRequest", ...item });
    }
  }

  async function launch(label) {
    currentLabel = label;
    const instrumentedPages = new WeakSet();
    const attachPageListeners = (page) => {
      if (instrumentedPages.has(page)) return;
      instrumentedPages.add(page);
      page.on("pageerror", (error) => events.push({ label, stream: "pageerror", text: error.message }));
      page.on("request", (request) =>
        events.push({ label, stream: "renderer-request", url: request.url(), resourceType: request.resourceType() }),
      );
      page.on("requestfailed", (request) =>
        events.push({
          label,
          stream: "renderer-requestfailed",
          url: request.url(),
          failure: request.failure()?.errorText ?? null,
        }),
      );
    };

    app = await electron.launch({
      executablePath,
      args: ["--no-sandbox", "--disable-gpu", "--use-mock-keychain"],
      env,
      timeout: 60000,
    });
    app.process().stdout?.on("data", (data) => events.push({ label, stream: "stdout", text: String(data) }));
    app.process().stderr?.on("data", (data) => events.push({ label, stream: "stderr", text: String(data) }));

    // Attach Playwright window listeners and Electron main-process session webRequest hooks
    // immediately after launch, before awaiting firstWindow(), to capture earliest network activity.
    app.on("window", attachPageListeners);
    for (const existingPage of app.windows()) attachPageListeners(existingPage);

    const identity = await app.evaluate(({ app: electronApp, session }) => {
      const store = (globalThis.__orvletSessionRequests = globalThis.__orvletSessionRequests || []);
      const hooked = (globalThis.__orvletHookedSessions = globalThis.__orvletHookedSessions || new WeakSet());
      const hookSession = (ses, partition) => {
        if (!ses || hooked.has(ses)) return;
        hooked.add(ses);
        ses.webRequest.onBeforeRequest((details, callback) => {
          store.push({
            url: details.url,
            method: details.method,
            resourceType: details.resourceType,
            partition,
          });
          callback({});
        });
      };
      hookSession(session.defaultSession, "default");
      electronApp.on("session-created", (ses) => hookSession(ses, "session-created"));
      return {
        packaged: electronApp.isPackaged,
        name: electronApp.getName(),
        userData: electronApp.getPath("userData"),
      };
    });

    assert.equal(identity.packaged, true, "A source-mode Electron launch does not qualify a package");
    assert.match(identity.name, /Orvlet/);
    const userDataRelativePath = relative(home, identity.userData);
    assert.ok(
      userDataRelativePath !== ".." &&
        !userDataRelativePath.startsWith(`..${sep}`) &&
        !isAbsolute(userDataRelativePath),
      `Electron userData must be isolated under ${home}; received ${identity.userData}`,
    );
    report.launches.push({ label, ...identity });

    const page = await app.firstWindow({ timeout: 60000 });
    attachPageListeners(page);
    await page.waitForFunction(() => Boolean(window.orvlet) && document.body.innerText.trim().length > 30, undefined, {
      timeout: 60000,
    });
    if (label === "first-run") {
      // The welcome dialog opens on the setup-profile step; Close leaves first-run setup for later (specs/onboarding.md).
      const welcome = page.getByRole("dialog").getByRole("button", { name: /^(Start Orvlet|Close)$/ }).first();
      await welcome.waitFor({ timeout: 10000 }).catch(() => {});
      if (await welcome.isVisible()) {
        await welcome.click();
        report.assertions.push("The first-run welcome dialog opens and can be dismissed");
      }
    }
    const trust = page.getByRole("button", { name: "Don't trust", exact: true });
    if (await trust.isVisible()) await trust.click();
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor({ timeout: 60000 });
    // Electron's main process exists before the Host has prepared session storage.
    // Check the isolated database only after the actual workspace has rendered.
    await access(sessionDbPath);
    const text = await page.locator("body").innerText();
    await writeFile(join(output, `${label}-body.txt`), text);
    await page.screenshot({ path: join(output, `${label}.png`), fullPage: true });
    assert.doesNotMatch(
      text,
      /Something went wrong|Failed to initialize|Application error|Sign in to continue|Log in to continue/i,
    );
    assert.match(text, /project|workspace|task|conversation/i, "The actual workspace UI must be rendered");
    return page;
  }

  try {
    const first = await launch("first-run");
    report.assertions.push("A real packaged Electron app opens a workspace UI without product/model credentials");
    const updateBridges = await first.evaluate(() =>
      ["getUpdateState", "quitAndInstallUpdate", "openUpdateStatusWindow"].filter((name) => name in window.orvlet),
    );
    assert.deepEqual(updateBridges, []);
    const manualUpdateBridges = await first.evaluate(() =>
      ["checkForUpdates", "downloadUpdate", "revealDownloadedUpdate", "openDownloadedUpdate"].filter(
        (name) => typeof window.orvlet[name] === "function",
      ),
    );
    assert.equal(manualUpdateBridges.length, 4);
    report.assertions.push("The preload exposes the specified manual update controls and no legacy automatic-install controls");
    await app.evaluate(
      ({ dialog }, projectPath) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectPath] });
      },
      project,
    );
    await first.evaluate(() => window.orvlet.executeDesktopCommand("openWorkspace"));
    await first.getByText("offline-project", { exact: false }).first().waitFor({ timeout: 30000 });
    // First-run onboarding (specs/onboarding.md): the welcome dialog appears once for the first project.
    const projectWelcome = first.getByRole("dialog").getByRole("button", { name: /^(Start Orvlet|Close)$/ }).first();
    if (await projectWelcome.isVisible()) await projectWelcome.click();
    const projectTrust = first.getByRole("button", { name: "Don't trust", exact: true });
    await projectTrust.waitFor({ timeout: 10000 }).catch(() => {});
    if (await projectTrust.isVisible()) await projectTrust.click();
    await first.evaluate(() => localStorage.setItem("orvlet-offline-persistence-probe", "preserved"));
    await first.waitForTimeout(2500);
    await drainSessionRequests(app, "first-run");
    await app.close();
    app = null;

    const reopened = await launch("reopened");
    assert.equal(await reopened.evaluate(() => localStorage.getItem("orvlet-offline-persistence-probe")), "preserved");
    await reopened.getByText("offline-project", { exact: false }).first().waitFor({ timeout: 30000 });
    assert.match(await readFile(join(project, "README.md"), "utf8"), /persistence test fixture/);
    report.assertions.push("Selected workspace, Electron profile data and existing project files survive closing and reopening");
    await drainSessionRequests(app, "reopened");

    const observedRequests = events.filter((event) => typeof event.url === "string");
    const nonLoopbackRequests = observedRequests.filter((event) => !isAllowedOfflineUrl(event.url));
    const vendorRequests = observedRequests.filter((event) => RETIRED_VENDOR_URL.test(event.url));
    report.networkIsolation.rendererAndSessionMonitoring = {
      attachedBeforeFirstWindow: true,
      totalObservedRequests: observedRequests.length,
      nonLoopbackRequestCount: nonLoopbackRequests.length,
      vendorRequestCount: vendorRequests.length,
    };
    assert.deepEqual(vendorRequests, [], "No observed renderer or session request may contact a retired vendor service");
    assert.deepEqual(
      nonLoopbackRequests,
      [],
      "No observed renderer or session request may contact any non-loopback host",
    );
    report.assertions.push(
      processSandbox.enforced
        ? "Zero non-loopback requests observed across early-attached renderer and Electron session webRequest hooks under process-level sandbox-exec isolation"
        : "Zero non-loopback requests observed across early-attached renderer and Electron session webRequest hooks (process-level sandbox receipt not supplied)",
    );
  } catch (error) {
    report.failures.push(error.stack || String(error));
    await drainSessionRequests(app, currentLabel);
    const failedPage = app?.windows()[0];
    if (failedPage && !failedPage.isClosed()) {
      await mkdir(output, { recursive: true });
      await writeFile(
        join(output, "failure-body.txt"),
        await failedPage.locator("body").innerText({ timeout: 5000 }).catch(() => "The failure page could not be read."),
      );
      await failedPage.screenshot({ path: join(output, "failure.png"), fullPage: true, timeout: 5000 }).catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch((error) => report.failures.push(String(error)));
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
    await writeFile(join(output, "events.json"), JSON.stringify(events, null, 2));
    console.log(JSON.stringify(report, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runPackagedSmoke();
}
