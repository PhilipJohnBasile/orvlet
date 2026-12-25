// The user's Chrome over CDP (specs/browser-use.md, "Your Chrome").
// Run with: pnpm exec tsx --test tests/real-chrome-backend.test.ts
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type {
  CdpConnection,
  CdpEvent,
} from "../packages/desktop/src/main/realChrome/cdpConnection.ts";
import { hostBrowserExecuteRequestResponseSchema } from "../packages/shared/src/validation.ts";
import {
  discoverBrowserWebSocketUrl,
  validateDebuggingPort,
} from "../packages/desktop/src/main/realChrome/cdpConnection.ts";
import { UserChromeBackend } from "../packages/desktop/src/main/realChrome/userChromeBackend.ts";
import {
  buildUserChromeLaunchArguments,
  launchUserChrome,
  userChromeLaunchCommand,
} from "../packages/desktop/src/main/realChrome/userChromeLauncher.ts";
import { createBrowserControlMainBridge } from "../packages/desktop/src/host/browserControlMainBridge.ts";
import { UserChromeExtensionScope } from "../packages/desktop/src/host/userChromeExtensionScope.ts";
import {
  selectBrowserForUrl,
  selectDefaultBrowser,
} from "../apps/orvlet-cli/packages/core/src/browser-client/selection.ts";

class FakeChrome implements CdpConnection {
  closed = false;
  readonly sent: Array<{ method: string; params: unknown; sessionId?: string }> = [];
  readonly pages = new Map<string, { url: string; title: string }>();
  private next = 1;
  private readonly events = new Set<(event: CdpEvent) => void>();
  private readonly closes = new Set<() => void>();

  async send(method: string, params?: unknown, sessionId?: string): Promise<unknown> {
    if (this.closed) throw new Error("closed");
    this.sent.push({ method, params, sessionId });
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "Target.createTarget": {
        const targetId = `T${this.next++}`;
        this.pages.set(`S-${targetId}`, { url: "about:blank", title: "" });
        return { targetId };
      }
      case "Target.attachToTarget":
        return { sessionId: `S-${String(p.targetId)}` };
      case "Runtime.evaluate": {
        const page = this.pages.get(sessionId ?? "") ?? { url: "about:blank", title: "" };
        if (String(p.expression).includes("location.href")) {
          return { result: { value: { ...page, width: 1200, height: 800 } } };
        }
        return { result: { value: null } };
      }
      case "Page.getNavigationHistory":
        return { currentIndex: 0, entries: [{ id: 1 }] };
      case "Page.navigate": {
        const page = this.pages.get(sessionId ?? "");
        if (page) {
          page.url = String(p.url);
          page.title = "Loaded";
        }
        queueMicrotask(() => this.emit({ method: "Page.loadEventFired", params: {}, sessionId }));
        return { frameId: "F", loaderId: "L" };
      }
      default:
        return {};
    }
  }
  onEvent(listener: (event: CdpEvent) => void) {
    this.events.add(listener);
    return () => this.events.delete(listener);
  }
  onClose(listener: () => void) {
    this.closes.add(listener);
    return () => this.closes.delete(listener);
  }
  close() {
    this.closed = true;
    for (const listener of this.closes) listener();
  }
  emit(event: CdpEvent) {
    for (const listener of this.events) listener(event);
  }
}

async function connected() {
  const chrome = new FakeChrome();
  const backend = new UserChromeBackend({
    discover: async (port) => ({
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x`,
      browser: "Chrome/140",
    }),
    connect: async () => chrome,
  });
  const state = await backend.connect(9333);
  assert.equal(state.state, "connected");
  const [descriptor] = backend.descriptors();
  assert.ok(descriptor);
  return { chrome, backend, descriptor };
}

const scopeA = (tabIds: string[] = [], activeTabId?: string) => ({
  taskScope: { tabIds, ...(activeTabId ? { activeTabId } : {}) },
});
const scopeB = () => ({ taskScope: { tabIds: [] as string[] } });

test("while connected, discovery reports the user's Chrome as a preferred cdp backend", async () => {
  const { backend, descriptor } = await connected();
  assert.equal(descriptor.type, "cdp");
  assert.equal(descriptor.name, "Your Chrome");
  assert.equal(descriptor.metadata?.userChrome, "true");
  assert.ok(descriptor.id.startsWith("chrome:"));
  const iab = {
    id: "iab:1",
    generation: 1,
    type: "iab" as const,
    name: "In-app",
    capabilities: {},
  };
  assert.equal(selectDefaultBrowser([iab, descriptor])?.id, descriptor.id);
  assert.equal(
    selectBrowserForUrl([iab, descriptor], "http://localhost:3000/", new Map()).id,
    descriptor.id,
  );
  backend.disconnect();
  assert.deepEqual(backend.descriptors(), []);
  assert.equal(selectDefaultBrowser([iab])?.id, "iab:1");
});

test("each task sees only the tabs it opened, and never the user's tabs", async () => {
  const { backend, descriptor, chrome } = await connected();
  const base = { browserId: descriptor.id, browserGeneration: descriptor.generation };
  const created = await backend.execute({ ...base, ...scopeA(), command: { method: "newTab" } });
  assert.equal(created.ok, true, JSON.stringify(created));
  const tabId = created.tab?.tabId ?? "";
  assert.ok(chrome.sent.some((command) => command.method === "Network.enable"));

  const listA = await backend.execute({ ...base, ...scopeA([tabId], tabId), command: { method: "list" } });
  const listB = await backend.execute({ ...base, ...scopeB(), command: { method: "list" } });
  assert.deepEqual(
    listA.tabs?.map((tab) => tab.tabId),
    [tabId],
  );
  assert.deepEqual(listB.tabs, []);
  const user = await backend.execute({ ...base, ...scopeA([tabId], tabId), command: { method: "listUserTabs" } });
  assert.deepEqual(user.userTabs, []);

  const foreign = await backend.execute({
    ...base,
    ...scopeB(),
    command: { method: "getState", tabId },
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error?.code, "backend_unavailable");

  const navigated = await backend.execute({
    ...base,
    ...scopeA([tabId], tabId),
    command: { method: "navigate", url: "https://example.com/", tabId },
  });
  assert.equal(navigated.ok, true, JSON.stringify(navigated));
  assert.equal(navigated.meta?.currentUrl, "https://example.com/");
  const blocked = await backend.execute({
    ...base,
    ...scopeA([tabId], tabId),
    command: { method: "navigate", url: "file:///etc/passwd", tabId },
  });
  assert.equal(blocked.error?.code, "navigation_blocked");
  const recording = await backend.execute({
    ...base,
    ...scopeA([tabId], tabId),
    command: { method: "recordingStart" },
  });
  assert.equal(recording.error?.code, "capability_unsupported");
});

test("console messages and exceptions from the Chrome tab reach the log commands", async () => {
  const { backend, descriptor, chrome } = await connected();
  const base = { browserId: descriptor.id, browserGeneration: descriptor.generation };
  const created = await backend.execute({ ...base, ...scopeA(), command: { method: "newTab" } });
  const tabId = created.tab?.tabId ?? "";
  const scoped = { ...base, ...scopeA([tabId], tabId) };
  const sessionId = "S-T1";
  chrome.emit({
    method: "Runtime.consoleAPICalled",
    sessionId,
    params: { type: "error", args: [{ type: "string", value: "widget failed" }] },
  });
  chrome.emit({
    method: "Runtime.exceptionThrown",
    sessionId,
    params: {
      exceptionDetails: {
        text: "Uncaught",
        exception: { description: "TypeError: x is undefined" },
      },
    },
  });
  chrome.emit({
    method: "Network.requestWillBeSent",
    sessionId,
    params: {
      requestId: "r1",
      type: "Fetch",
      request: { url: "http://127.0.0.1:9/api", method: "GET", headers: {} },
    },
  });
  chrome.emit({
    method: "Network.loadingFailed",
    sessionId,
    params: { requestId: "r1", errorText: "net::ERR_CONNECTION_REFUSED" },
  });
  const messages = await backend.execute({
    ...scoped,
    command: { method: "consoleMessages", tabId, level: "error" },
  });
  assert.deepEqual(
    messages.consoleMessages?.map((message) => message.text),
    ["widget failed", "Uncaught TypeError: x is undefined"],
  );
  const failed = await backend.execute({
    ...scoped,
    command: { method: "networkRequests", tabId, failedOnly: true },
  });
  assert.equal(failed.networkRequests?.[0]?.errorText, "net::ERR_CONNECTION_REFUSED");
});

test("a disconnected or replaced connection refuses stale commands", async () => {
  const { backend, descriptor, chrome } = await connected();
  chrome.close();
  const result = await backend.execute({
    browserId: descriptor.id,
    browserGeneration: descriptor.generation,
    ...scopeA(),
    command: { method: "list" },
  });
  assert.equal(result.error?.code, "backend_unavailable");
  assert.equal(backend.getState().state, "disconnected");
});

test("the debugging port and the DevTools address must be on this computer", async () => {
  assert.throws(() => validateDebuggingPort(80));
  assert.throws(() => validateDebuggingPort(70000));
  assert.equal(validateDebuggingPort(9222), 9222);
  const fakeFetch = (webSocketDebuggerUrl: string) =>
    (async () =>
      new Response(JSON.stringify({ webSocketDebuggerUrl, Browser: "Chrome/140" }), {
        status: 200,
      })) as unknown as typeof fetch;
  const ok = await discoverBrowserWebSocketUrl(
    9222,
    fakeFetch("ws://localhost:9222/devtools/browser/abc"),
  );
  assert.equal(ok.webSocketDebuggerUrl, "ws://127.0.0.1:9222/devtools/browser/abc");
  await assert.rejects(
    discoverBrowserWebSocketUrl(9222, fakeFetch("ws://evil.test:9222/devtools/browser/abc")),
  );
  await assert.rejects(
    discoverBrowserWebSocketUrl(9222, fakeFetch("ws://127.0.0.1:9999/devtools/browser/abc")),
  );
});

test("Launch Chrome for Orvlet uses a dedicated profile folder and a loopback port", async () => {
  const args = buildUserChromeLaunchArguments(45123, "/data/chrome-for-orvlet");
  assert.deepEqual(args.slice(0, 2), [
    "--remote-debugging-port=45123",
    "--user-data-dir=/data/chrome-for-orvlet",
  ]);
  assert.ok(args.includes("--no-first-run"));
  assert.match(
    userChromeLaunchCommand(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      9222,
      "/p",
    ),
    /^'\/Applications\/Google Chrome\.app\/Contents\/MacOS\/Google Chrome' --remote-debugging-port=9222 --user-data-dir=\/p/,
  );
  const spawned: Array<{ command: string; args: string[] }> = [];
  let probes = 0;
  const profileDirectory = `${process.env.TMPDIR ?? "/tmp"}/orvlet-launch-test-profile-${process.pid}`;
  await launchUserChrome({
    executablePath: "/bin/chrome",
    profileDirectory,
    port: 45123,
    spawnImpl: (command, spawnArgs) => {
      spawned.push({ command, args: spawnArgs });
      return { unref() {}, once() {} };
    },
    discover: async () => {
      probes += 1;
      if (probes < 2) throw new Error("not yet");
      return { webSocketDebuggerUrl: "ws://127.0.0.1:45123/devtools/browser/x", browser: "Chrome" };
    },
  });
  await rm(profileDirectory, { recursive: true, force: true });
  assert.equal(spawned[0]?.command, "/bin/chrome");
  assert.ok(
    spawned[0]?.args.some(
      (arg) => arg === `--user-data-dir=${profileDirectory}`,
    ),
  );
});

test("the Local Host lists the user's Chrome from Main and routes its commands there", async () => {
  const posted: Array<{ requestId: string; browserId: string; command: { method: string } }> = [];
  const bridge = createBrowserControlMainBridge({
    postToMain: (message) => {
      posted.push(message as never);
      const reply =
        message.browserId === "orvlet-backends"
          ? {
              ok: true,
              value: {
                browsers: [
                  {
                    id: "chrome:1",
                    generation: 1,
                    type: "cdp",
                    name: "Your Chrome",
                    capabilities: {},
                  },
                  { id: "evil:1", generation: 1, type: "cdp", name: "Other", capabilities: {} },
                ],
              },
              elapsedMs: 0,
            }
          : { ok: true, elapsedMs: 0 };
      queueMicrotask(
        () => void bridge.handleResult({ requestId: message.requestId, result: reply as never }),
      );
    },
  });
  const browsers = await bridge.list();
  assert.deepEqual(
    browsers.map((browser) => browser.type),
    ["iab", "cdp"],
  );
  assert.equal(browsers[1]?.id, "chrome:1");
  const result = await bridge.execute({
    browserId: "chrome:1",
    browserGeneration: 1,
    sessionId: "task-a",
    command: { method: "list" },
  });
  assert.equal(result.ok, true);
  assert.equal(posted.at(-1)?.browserId, "chrome:1");
  const stale = await bridge.execute({
    browserId: "iab:other",
    sessionId: "task-a",
    command: { method: "list" },
  });
  assert.equal(stale.ok, false);
  bridge.dispose();
});

test("the Local Host owns Chrome tab scopes by workspace identity, remote session and task", async () => {
  const posted: Array<Record<string, unknown>> = [];
  let bridge: ReturnType<typeof createBrowserControlMainBridge>;
  let connected = true;
  bridge = createBrowserControlMainBridge({
    postToMain: (message) => {
      posted.push(message as unknown as Record<string, unknown>);
      const request = message as unknown as {
        requestId: string;
        browserId: string;
        browserGeneration: number;
        browserTaskScope?: { tabIds: string[]; activeTabId?: string };
        command: { method: string };
      };
      const result = request.browserId === "orvlet-backends"
        ? {
            ok: true,
            value: {
              browsers: connected
                ? [{
                    id: "chrome:extension",
                    generation: 7,
                    type: "extension",
                    name: "Your Chrome",
                    capabilities: {},
                    metadata: { userChromeExtension: "true", userChrome: "true", preferred: "true" },
                  }]
                : [],
            },
            elapsedMs: 0,
          }
        : request.command.method === "newTab"
          ? {
              ok: true,
              tab: { tabId: "agent-tab-1", url: "about:blank", title: "", viewport: { width: 1280, height: 720 } },
              meta: { tabId: "agent-tab-1", openTabIds: ["agent-tab-1"] },
              elapsedMs: 0,
            }
          : {
              ok: true,
              ...(request.command.method === "list"
                ? { tabs: (request.browserTaskScope?.tabIds ?? []).map((tabId) => ({ tabId, url: "about:blank", title: "", active: true })) }
                : {}),
              meta: { openTabIds: request.command.method === "closeSession" ? [] : request.browserTaskScope?.tabIds ?? [] },
              elapsedMs: 0,
            };
      queueMicrotask(() => void bridge.handleResult({ requestId: request.requestId, result: result as never }));
    },
  });
  const base = {
    browserId: "chrome:extension",
    browserGeneration: 7,
    sessionId: "task-a",
    workspacePath: "/repo",
    workspaceIdentity: "workspace-remote-a",
    remoteSessionId: "remote-a",
  };
  const discovered = await bridge.list();
  assert.equal(discovered.find((browser) => browser.metadata?.userChromeExtension === "true")?.type, "extension");
  assert.equal(selectDefaultBrowser(discovered)?.id, "chrome:extension");
  const created = await bridge.execute({ ...base, command: { method: "newTab" } });
  assert.equal(created.ok, true);
  assert.deepEqual(posted.at(-1)?.browserTaskScope, { tabIds: [] });

  await bridge.execute({ ...base, command: { method: "list" } });
  assert.deepEqual(posted.at(-1)?.browserTaskScope, { tabIds: ["agent-tab-1"], activeTabId: "agent-tab-1" });
  const sameIdentityDifferentPath = await bridge.execute({
    ...base,
    workspacePath: "/another-local-checkout",
    workspaceIdentity: " workspace-remote-a ",
    command: { method: "list" },
  });
  assert.deepEqual(sameIdentityDifferentPath.tabs?.map((tab) => tab.tabId), ["agent-tab-1"]);
  for (const owner of [
    { sessionId: "task-b" },
    { workspaceIdentity: "workspace-remote-b" },
    { remoteSessionId: "remote-b" },
  ]) {
    const isolated = await bridge.execute({ ...base, ...owner, command: { method: "list" } });
    assert.deepEqual(isolated.tabs, [], "different tasks, workspace identities and remote sessions stay isolated");
  }
  const callsBeforeForeignTab = posted.length;
  const foreign = await bridge.execute({
    ...base,
    remoteSessionId: "remote-b",
    command: { method: "getState", tabId: "agent-tab-1" },
  });
  assert.equal(foreign.error?.code, "backend_unavailable");
  assert.equal(posted.length, callsBeforeForeignTab, "foreign tab IDs stop in the Local Host");

  const staleGeneration = await bridge.execute({
    ...base,
    browserGeneration: 8,
    command: { method: "list" },
  });
  assert.equal(staleGeneration.error?.code, "backend_unavailable");
  const afterStale = await bridge.execute({ ...base, command: { method: "list" } });
  assert.equal(afterStale.ok, true);
  assert.deepEqual(posted.at(-1)?.browserTaskScope, { tabIds: [] }, "generation change clears Host membership");

  bridge.dispose();
});

test("Local Host tab ownership keeps concurrent tab changes and ignores stale list snapshots", () => {
  const scope = new UserChromeExtensionScope();
  const request = (command: unknown) => ({
    browserId: "chrome:extension",
    browserGeneration: 3,
    sessionId: "task-a",
    workspacePath: "/repo",
    command: command as never,
  });
  const resultForTab = (tabId: string) => ({
    ok: true,
    meta: { tabId, openTabIds: [tabId] },
    elapsedMs: 0,
  }) as never;

  const first = scope.begin(request({ method: "newTab" }));
  const second = scope.begin(request({ method: "newTab" }));
  assert.ok(!("error" in first));
  assert.ok(!("error" in second));
  scope.complete(second.key, second.sequence, { method: "newTab" } as never, resultForTab("tab-b"));
  scope.complete(first.key, first.sequence, { method: "newTab" } as never, resultForTab("tab-a"));

  const staleList = scope.begin(request({ method: "list" }));
  const newerCreate = scope.begin(request({ method: "newTab" }));
  assert.ok(!("error" in staleList));
  assert.ok(!("error" in newerCreate));
  scope.complete(newerCreate.key, newerCreate.sequence, { method: "newTab" } as never, resultForTab("tab-c"));
  scope.complete(
    staleList.key,
    staleList.sequence,
    { method: "list" } as never,
    {
      ok: true,
      tabs: ["tab-a", "tab-b"].map((tabId) => ({ tabId, active: false })),
      meta: { openTabIds: ["tab-a", "tab-b"] },
      elapsedMs: 0,
    } as never,
  );

  const currentList = scope.begin(request({ method: "list" }));
  assert.ok(!("error" in currentList));
  assert.deepEqual(new Set(currentList.tabIds), new Set(["tab-a", "tab-b", "tab-c"]));
  scope.clear();
  const afterDispose = scope.begin(request({ method: "list" }));
  assert.ok(!("error" in afterDispose));
  assert.deepEqual(afterDispose.tabIds, []);
  scope.abandon(afterDispose.key, afterDispose.sequence);

  const capacityScope = new UserChromeExtensionScope();
  const capacityRequest = (command: unknown) => ({
    ...request(command),
    sessionId: "task-capacity",
  });
  for (let index = 0; index < 199; index += 1) {
    const created = capacityScope.begin(capacityRequest({ method: "newTab" }));
    assert.ok(!("error" in created));
    capacityScope.complete(
      created.key,
      created.sequence,
      { method: "newTab" } as never,
      resultForTab(`tab-${index}`),
    );
  }
  const finalSlot = capacityScope.begin(capacityRequest({ method: "newTab" }));
  assert.ok(!("error" in finalSlot));
  const overLimit = capacityScope.begin(capacityRequest({ method: "newTab" }));
  assert.ok("error" in overLimit);
  capacityScope.abandon(finalSlot.key, finalSlot.sequence);
});

test("the Host-to-Main browser request validates its bounded task tab scope", () => {
  const request = {
    type: "browser-execute-request",
    requestId: "request-1",
    browserId: "chrome:extension",
    browserGeneration: 3,
    sessionId: "task-a",
    workspacePath: "/repo",
    command: { method: "list" },
    browserTaskScope: { tabIds: ["tab-a", "tab-b"], activeTabId: "tab-a" },
  };
  assert.equal(hostBrowserExecuteRequestResponseSchema.safeParse(request).success, true);
  assert.equal(
    hostBrowserExecuteRequestResponseSchema.safeParse({
      ...request,
      browserTaskScope: { ...request.browserTaskScope, tabIds: Array.from({ length: 201 }, (_, index) => `tab-${index}`) },
    }).success,
    false,
  );
  assert.equal(
    hostBrowserExecuteRequestResponseSchema.safeParse({
      ...request,
      browserTaskScope: { ...request.browserTaskScope, unowned: true },
    }).success,
    false,
  );
});
