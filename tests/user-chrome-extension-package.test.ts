// Run with: pnpm exec tsx --test tests/user-chrome-extension-package.test.ts
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  UserChromeExtensionBridge,
  userChromeExtensionId,
} from "../packages/desktop/src/main/realChrome/userChromeExtensionBridge.ts";
import type { CdpConnection } from "../packages/desktop/src/main/realChrome/cdpConnection.ts";

const extensionDirectory = join(
  import.meta.dirname,
  "../packages/desktop/resources/orvlet-chrome-extension",
);

test("the shipped Chrome extension requests only debugger access and bundles its UI", async () => {
  const manifest = JSON.parse(
    await readFile(join(extensionDirectory, "manifest.json"), "utf8"),
  ) as {
    manifest_version?: number;
    minimum_chrome_version?: string;
    permissions?: string[];
    host_permissions?: string[];
    background?: { service_worker?: string };
    action?: { default_popup?: string };
    key?: string;
  };
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, "116");
  assert.deepEqual(manifest.permissions, ["debugger", "contextMenus"]); // row 1818: context menu added; tab/page access is optional
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.equal(manifest.background?.service_worker, "service-worker.js");
  assert.equal(manifest.action?.default_popup, "popup.html");
  await Promise.all(
    ["service-worker.js", "page-share.js", "popup.html", "popup.js"].map((file) =>
      stat(join(extensionDirectory, file)),
    ),
  );
  assert.match(await userChromeExtensionId(extensionDirectory), /^[a-p]{32}$/u);
});

test("the extension never enumerates or accesses the user's other tabs or profile storage", async () => {
  const worker = await readFile(join(extensionDirectory, "service-worker.js"), "utf8");
  assert.doesNotMatch(worker, /chrome\.tabs\.query|chrome\.cookies|chrome\.history|chrome\.scripting/u);
  assert.match(worker, /chrome\.tabs\.create\(\{ url: "about:blank"/u);
  assert.match(worker, /tabsByTarget\.get\(targetId\)/u);
  assert.match(worker, /Orvlet can close only a tab it created/u);
  assert.match(worker, /debuggerSessions\.get\(eventParams\.sessionId\)/u);
});

interface CdpMessage {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
  params?: unknown;
  sessionId?: string;
}

class ChromeDebugSession {
  private nextId = 1;
  private readonly pending = new Map<number, (message: CdpMessage) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(raw.toString()) as CdpMessage;
      } catch {
        return;
      }
      if (typeof message.id !== "number") return;
      const resolve = this.pending.get(message.id);
      if (!resolve) return;
      this.pending.delete(message.id);
      resolve(message);
    });
  }

  static async connect(url: string): Promise<ChromeDebugSession> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return new ChromeDebugSession(socket);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (message) => {
        if (message.error) reject(new Error(message.error.message ?? `${method} failed`));
        else resolve(message.result);
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async openPage(url: string): Promise<{ targetId: string; sessionId: string }> {
    const target = (await this.send("Target.createTarget", { url })) as { targetId: string };
    const attached = (await this.send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    })) as { sessionId: string };
    await this.send("Page.enable", {}, attached.sessionId);
    await this.send("Runtime.enable", {}, attached.sessionId);
    return { targetId: target.targetId, sessionId: attached.sessionId };
  }

  async evaluate(sessionId: string, expression: string): Promise<unknown> {
    const response = (await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    )) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "page evaluation failed");
    }
    return response.result?.value;
  }

  async waitForDocument(sessionId: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await this.evaluate(sessionId, "document.readyState")) === "complete") return;
      } catch {
        // Navigation may replace the execution context between polls.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Chrome test page did not finish loading.");
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close();
  }
}

async function freeLoopbackPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForChrome(port: number, process: ChildProcess): Promise<string> {
  // A loaded shared machine can take well over 15 s to start a fresh profile.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) throw new Error(`Disposable Chrome exited with ${process.exitCode}.`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        const version = (await response.json()) as { webSocketDebuggerUrl?: string };
        if (version.webSocketDebuggerUrl) return version.webSocketDebuggerUrl;
      }
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Disposable Chrome did not start its loopback DevTools endpoint.");
}

test(
  "real Chrome extension uses a synthetic sign-in and leaves a pre-existing tab untouched",
  { skip: process.env.ORVLET_RUN_CHROME_EXTENSION_INTEGRATION !== "1" },
  async (t) => {
    const chromePath =
      process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    try {
      await access(chromePath);
    } catch {
      t.skip(`Chrome was not found at ${chromePath}.`);
      return;
    }

    const server = createHttpServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/login") {
        response.setHeader("Set-Cookie", "orvlet-fixture-session=synthetic-user; HttpOnly; SameSite=Lax; Path=/");
      }
      const signedIn =
        path === "/login" ||
        request.headers.cookie?.includes("orvlet-fixture-session=synthetic-user") === true;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(
        `<!doctype html><html><head><title>${signedIn ? "Signed in as Synthetic Test User" : "Not signed in"}</title></head><body><h1>${signedIn ? "Signed in as Synthetic Test User" : "Not signed in"}</h1><p>Disposable local acceptance fixture.</p></body></html>`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const localOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const profileDirectory = await mkdtemp(join(tmpdir(), "orvlet-chrome-extension-"));
    const debuggingPort = await freeLoopbackPort();
    const chromeProcess = spawn(
      chromePath,
      [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--enable-automation",
        // ORVLET_CHROME_EXTENSION_HEADLESS=1 avoids any window on a shared machine.
        ...(process.env.ORVLET_CHROME_EXTENSION_HEADLESS === "1"
          ? ["--headless"]
          : ["--window-position=-32000,-32000", "--window-size=800,600"]),
        `--user-data-dir=${profileDirectory}`,
        `--remote-debugging-port=${debuggingPort}`,
        `--disable-extensions-except=${extensionDirectory}`,
        `--load-extension=${extensionDirectory}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const chromeLogs: string[] = [];
    chromeProcess.stderr?.on("data", (chunk: Buffer) => chromeLogs.push(chunk.toString("utf8")));
    let debug: ChromeDebugSession | undefined;
    let extensionConnection: CdpConnection | undefined;
    const extensionBridge = new UserChromeExtensionBridge({
      extensionDirectory,
      onConnection: (connection) => {
        extensionConnection = connection;
      },
    });

    t.after(async () => {
      extensionBridge.dispose();
      await debug?.close();
      if (chromeProcess.exitCode === null && chromeProcess.signalCode === null) {
        chromeProcess.kill("SIGTERM");
        await Promise.race([once(chromeProcess, "exit"), new Promise((resolve) => setTimeout(resolve, 3000))]);
        if (chromeProcess.exitCode === null && chromeProcess.signalCode === null) chromeProcess.kill("SIGKILL");
      }
      await rm(profileDirectory, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const browserSocketUrl = await waitForChrome(debuggingPort, chromeProcess);
    debug = await ChromeDebugSession.connect(browserSocketUrl);
    const preExistingPage = await debug.openPage(`${localOrigin}/login`);
    await debug.waitForDocument(preExistingPage.sessionId);
    const before = await debug.evaluate(
      preExistingPage.sessionId,
      "({url: location.href, title: document.title, text: document.body.innerText})",
    ) as { url: string; title: string; text: string };
    assert.equal(before.title, "Signed in as Synthetic Test User");

    const extensionId = await userChromeExtensionId(extensionDirectory);
    const pairing = await extensionBridge.preparePairing();
    const targetsBeforePopup = await debug.send("Target.getTargets") as {
      targetInfos?: Array<{ type: string; url: string }>;
    };
    if (!targetsBeforePopup.targetInfos?.some((target) =>
      target.type === "service_worker" && target.url.startsWith(`chrome-extension://${extensionId}/`))) {
      // Branded Google Chrome 137 and later ignore --load-extension; Chrome for Testing and
      // Chromium still honor it. Report that instead of failing or blaming a policy.
      const product = ((await debug.send("Browser.getVersion")) as { product?: string }).product ?? "";
      const major = Number(/\/(\d+)\./u.exec(product)?.[1] ?? 0);
      const forTesting = /for Testing/iu.test(product) || chromePath.includes("Chrome for Testing") ||
        /chromium/iu.test(chromePath);
      if (major >= 137 && !forTesting) {
        t.skip(`Branded ${product} ignores --load-extension; set CHROME_BIN to Chrome for Testing.`);
        return;
      }
      const browserCommandLine = await debug.send("Browser.getBrowserCommandLine").catch(() => ({}));
      const manager = await debug.openPage("chrome://extensions/");
      await debug.waitForDocument(manager.sessionId);
      const extensionPageText = await debug.evaluate(
        manager.sessionId,
        `(() => { const text = []; const visit = (node) => { if (!node) return; if (node.nodeType === 1 && node.innerText) text.push(node.innerText); if (node.shadowRoot) visit(node.shadowRoot); for (const child of node.children ?? []) visit(child); }; visit(document.documentElement); return [...new Set(text)].join("\\n").slice(0, 10000); })()`,
      );
      if (String(extensionPageText).includes("This setting is managed by your administrator.")) {
        t.skip("The installed Chrome policy blocks unpacked extensions in this environment.");
        return;
      }
      assert.fail(
        `Chrome didn't load the Orvlet extension service worker. Targets: ${JSON.stringify(targetsBeforePopup.targetInfos)}\nCommand line: ${JSON.stringify(browserCommandLine)}\nExtensions page: ${String(extensionPageText)}\n${chromeLogs.join("").slice(-3000)}`,
      );
    }
    const popup = await debug.openPage(`chrome-extension://${extensionId}/popup.html`);
    await debug.waitForDocument(popup.sessionId);
    assert.equal(await debug.evaluate(popup.sessionId, "chrome.runtime.id"), extensionId);
    await debug.evaluate(
      popup.sessionId,
      `(() => { const input = document.getElementById("pairing-code"); input.value = ${JSON.stringify(pairing.pairingCode)}; input.dispatchEvent(new Event("input", {bubbles: true})); document.getElementById("connect").click(); return true; })()`,
    );
    const pairDeadline = Date.now() + 10_000;
    while (extensionBridge.getState().state !== "connected" && Date.now() < pairDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (extensionBridge.getState().state !== "connected" || !extensionConnection) {
      const popupError = await debug.evaluate(popup.sessionId, "document.getElementById('error').textContent");
      assert.fail(`The unpacked Chrome extension did not pair: ${String(popupError)}`);
    }
    await debug.send("Target.closeTarget", { targetId: popup.targetId });
    assert.deepEqual(await extensionConnection.send("Target.setDiscoverTargets", { discover: true }), {});

    const created = await extensionConnection.send("Target.createTarget", {
      url: "about:blank",
      background: false,
    }) as { targetId: string };
    const attached = await extensionConnection.send("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    }) as { sessionId: string };
    await extensionConnection.send("Page.enable", {}, attached.sessionId);
    await extensionConnection.send("Runtime.enable", {}, attached.sessionId);
    await extensionConnection.send("Network.enable", {}, attached.sessionId);
    await extensionConnection.send("Page.navigate", { url: `${localOrigin}/whoami` }, attached.sessionId);
    const taskStateDeadline = Date.now() + 10_000;
    let taskTitle = "";
    while (Date.now() < taskStateDeadline) {
      try {
        const pageState = await extensionConnection.send(
          "Runtime.evaluate",
          { expression: "({url: location.href, title: document.title})", returnByValue: true },
          attached.sessionId,
        ) as { result?: { value?: { url?: string; title?: string } } };
        taskTitle = pageState.result?.value?.title ?? "";
        if (pageState.result?.value?.url === `${localOrigin}/whoami` && taskTitle) break;
      } catch {
        // Navigation replaces the target execution context while the page loads.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(taskTitle, "Signed in as Synthetic Test User", "the task tab reused the synthetic profile cookie");

    const ownedTargets = await extensionConnection.send("Target.getTargets", {}, attached.sessionId) as {
      targetInfos?: Array<{ targetId: string }>;
    };
    assert.deepEqual(ownedTargets.targetInfos?.map((target) => target.targetId), [created.targetId]);
    await assert.rejects(
      extensionConnection.send("Target.attachToTarget", { targetId: preExistingPage.targetId, flatten: true }),
      /tab it created/u,
      "the extension refuses an existing user tab",
    );
    await assert.rejects(
      extensionConnection.send("Target.closeTarget", { targetId: preExistingPage.targetId }),
      /tab it created/u,
      "the extension cannot close an existing user tab",
    );
    assert.deepEqual(
      await extensionConnection.send("Target.closeTarget", { targetId: created.targetId }),
      { success: true },
    );

    const after = await debug.evaluate(
      preExistingPage.sessionId,
      "({url: location.href, title: document.title, text: document.body.innerText})",
    );
    assert.deepEqual(after, before, "the existing signed-in tab remains open and unchanged");
    extensionBridge.disconnect();
    assert.equal(extensionBridge.getState().state, "disconnected");
  },
);
