// Run with: pnpm exec tsx --test tests/plugin-surface-sandbox-row1507.test.ts
// Row 1507 (specs/plugin-surfaces.md, "Security model"): a plugin panel is mounted exactly like an
// MCP App: its own opaque-origin sandbox per plugin and surface, no network from its documents or
// the partition, no Node in the guest, only Main's bridge preload, and no Orvlet IPC from the guest.
// These are the pure policies Main applies; the real-Electron check stays in the acceptance harness.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pluginSurfaceResourceUri } from "../packages/shared/src/plugin-surfaces.js";
import { parseArtifactUrl } from "../packages/shared/src/artifacts.js";
import { ArtifactMountStore } from "../packages/desktop/src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../packages/desktop/src/main/artifacts/artifactProtocolHandler.js";
import { injectMcpAppDocumentBootstrap } from "../packages/desktop/src/main/artifacts/mcpAppHostPage.js";
import {
  applyArtifactWebviewAttachPolicy,
  buildArtifactProxyConfig,
  decideArtifactPartitionRequest,
} from "../packages/desktop/src/main/artifacts/artifactSandboxPolicy.js";
import {
  installAppIpcSenderGate,
  isTrustedAppIpcSender,
  readIpcSenderFacts,
  type GateableIpcMain,
} from "../packages/desktop/src/main/desktopIpcSenderGate.js";

const PANEL_HTML = `<!doctype html><title>Counter</title><script>
  fetch("http://127.0.0.1:9/").catch(() => {});
  window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, "*");
</script>`;

async function mountPanel(store: ArtifactMountStore, pluginId: string, surfaceId: string) {
  return store.mountMcpApp({
    workspaceKey: "/work",
    serverName: `plugin:${pluginId}`,
    resourceUri: pluginSurfaceResourceUri(pluginId, "panel", surfaceId),
    html: PANEL_HTML,
  });
}

test("a plugin panel gets its own sandboxed origin with no network, frames, workers or forms", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-surface-sandbox-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactMountStore(join(root, "mounts"));
  await store.reset();
  const counter = await mountPanel(store, "counter@local", "counter");
  const otherSurface = await mountPanel(store, "counter@local", "notes");
  const otherPlugin = await mountPanel(store, "notes@local", "counter");
  assert.match(counter.host, /^mcp-[a-f0-9]{40}$/u);
  assert.notEqual(counter.host, otherSurface.host, "each surface is its own origin");
  assert.notEqual(counter.host, otherPlugin.host, "each plugin is its own origin");

  const handler = createArtifactProtocolHandler(store);
  const hostPage = await handler({ url: counter.url });
  const hostHtml = await hostPage.text();
  assert.match(hostHtml, /sandbox="allow-scripts allow-forms"/u);
  assert.doesNotMatch(hostHtml, /allow-same-origin/u, "the panel's frame has an opaque origin");
  assert.match(hostHtml, /allow=""/u, "no browser features are delegated");
  assert.match(hostPage.headers.get("Content-Security-Policy") ?? "", /script-src 'none'/u);

  const app = await handler({ url: counter.url.replace("index.html", "app.html") });
  assert.equal(await app.text(), injectMcpAppDocumentBootstrap(PANEL_HTML));
  const csp = app.headers.get("Content-Security-Policy") ?? "";
  for (const directive of [
    "default-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.includes(directive), `${directive} in ${csp}`);
  }
  assert.match(app.headers.get("Permissions-Policy") ?? "", /camera=\(\), microphone=\(\), geolocation=\(\)/u);

  // The partition lets nothing but the artifact scheme out of a plugin page, not even a CDN file the
  // lookup would approve, and every other connection goes to the blackhole proxy.
  const pageUrl = counter.url.replace("index.html", "app.html");
  const approvedEverywhere = () => ["https://cdn.jsdelivr.net/npm/x@1.0.0/x.js"];
  for (const [url, resourceType] of [
    ["http://127.0.0.1:9/", "xhr"],
    ["http://localhost:11434/api/tags", "xhr"],
    ["https://example.com/collect", "ping"],
    ["wss://example.com/socket", "webSocket"],
    ["https://cdn.jsdelivr.net/npm/x@1.0.0/x.js", "script"],
    ["file:///etc/passwd", "other"],
  ] as const) {
    assert.equal(decideArtifactPartitionRequest({ url, resourceType, pageUrl }, approvedEverywhere), "cancel", url);
  }
  assert.equal(decideArtifactPartitionRequest({ url: counter.url, resourceType: "mainFrame" }, approvedEverywhere), "allow");
  assert.equal(buildArtifactProxyConfig([]).proxyBypassRules, "<-loopback>", "loopback is proxied too");
});

test("the plugin panel guest has no Node, only Main's bridge preload, and no Orvlet IPC", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-surface-guest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ArtifactMountStore(join(root, "mounts"));
  await store.reset();
  const counter = await mountPanel(store, "counter@local", "counter");
  assert.equal(parseArtifactUrl(counter.url)?.path, "index.html");

  const preferences: Record<string, unknown> = { preload: "/renderer-chosen.js", nodeIntegration: true, sandbox: false };
  const params: Record<string, string | undefined> = {
    src: counter.url,
    preload: "file:///renderer-chosen.js",
    nodeintegration: "true",
    nodeintegrationinsubframes: "true",
    webpreferences: "contextIsolation=no",
    disablewebsecurity: "true",
    allowpopups: "true",
  };
  assert.deepEqual(applyArtifactWebviewAttachPolicy(preferences, params, "/main/artifactMcpAppBridge.cjs"), { allow: true });
  assert.equal(preferences.preload, "/main/artifactMcpAppBridge.cjs", "only Main's bridge preload");
  assert.equal(preferences.nodeIntegration, false);
  assert.equal(preferences.nodeIntegrationInSubFrames, false);
  assert.equal(preferences.nodeIntegrationInWorker, false);
  assert.equal(preferences.contextIsolation, true);
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.webSecurity, true);
  assert.equal(preferences.webviewTag, false);
  for (const key of ["preload", "nodeintegration", "nodeintegrationinsubframes", "webpreferences", "disablewebsecurity", "allowpopups"]) {
    assert.equal(params[key], undefined, `${key} is removed`);
  }
  assert.equal(
    applyArtifactWebviewAttachPolicy({}, { src: counter.url.replace("index.html", "app.html") }, "/bridge.cjs").allow,
    false,
    "the panel document itself is never a webview top page",
  );

  // Orvlet IPC answers only the main frame of an Orvlet window; the panel's guest is refused.
  const appUrl = "file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/index.html";
  const isAppUrl = (url: string) => url === appUrl;
  const guest = { sender: { getType: () => "webview", mainFrame: { url: counter.url } }, senderFrame: { url: counter.url } };
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts(guest as never), isAppUrl), false);
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  class FakeIpcMain extends EventEmitter implements GateableIpcMain {
    handle(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
      handlers.set(channel, listener as never);
    }
    handleOnce(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
      handlers.set(channel, listener as never);
    }
  }
  const ipc = new FakeIpcMain();
  installAppIpcSenderGate(ipc, { isAppUrl, exemptChannels: new Set(), onRejected: () => {} });
  let reached = false;
  ipc.handle("plugin-management:pluginStorage", () => {
    reached = true;
  });
  assert.throws(() => handlers.get("plugin-management:pluginStorage")!(guest), /unexpected frame/u);
  assert.equal(reached, false, "a plugin page cannot reach a privileged channel directly");
});
