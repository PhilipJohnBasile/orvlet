import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalArtifactManifestJson, parseArtifactUrl } from "../packages/shared/src/artifacts.js";
import { ArtifactMountStore } from "../packages/desktop/src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../packages/desktop/src/main/artifacts/artifactProtocolHandler.js";
import { injectMcpAppDocumentBootstrap } from "../packages/desktop/src/main/artifacts/mcpAppHostPage.js";
import {
  ARTIFACT_BLACKHOLE_PROXY,
  ARTIFACT_WEBRTC_IP_HANDLING_POLICY,
  applyArtifactWebviewAttachPolicy,
  buildArtifactContentSecurityPolicy,
  buildArtifactProxyConfig,
  decideArtifactPartitionRequest,
  isArtifactNavigationAllowed,
  resolveArtifactScopeHost,
} from "../packages/desktop/src/main/artifacts/artifactSandboxPolicy.js";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function versionHash(entry: string, files: Array<{ path: string; data: Uint8Array }>) {
  return sha(
    canonicalArtifactManifestJson({
      entry,
      files: files.map((file) => ({ path: file.path, sha256: sha(file.data), size: file.data.byteLength })),
    }),
  );
}

async function withStore(run: (store: ArtifactMountStore, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-mounts-"));
  const store = new ArtifactMountStore(join(root, "mounts"));
  await store.reset();
  try {
    await run(store, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const encoder = new TextEncoder();
const files = [
  { path: "index.html", data: encoder.encode("<h1>chart</h1><script src='app.js'></script>") },
  { path: "app.js", data: encoder.encode("console.log(1)") },
];

test("a mount serves only its own files, with the artifact policy and headers", async () => {
  await withStore(async (store) => {
    const hash = versionHash("index.html", files);
    const mounted = await store.mount({ scopeKey: "task-1", versionHash: hash, entry: "index.html", files });
    assert.equal(mounted.url, `orvlet-artifact://task-1/${hash}/index.html`);
    const handler = createArtifactProtocolHandler(store);
    const ok = await handler({ url: mounted.url });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "<h1>chart</h1><script src='app.js'></script>");
    const csp = ok.headers.get("Content-Security-Policy") ?? "";
    for (const directive of [
      "default-src 'none'",
      "connect-src 'self'",
      "frame-src 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      "worker-src 'none'",
    ]) {
      assert.ok(csp.includes(directive), `missing ${directive}`);
    }
    assert.equal(ok.headers.get("Cache-Control"), "no-store");
    assert.equal(ok.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal((await handler({ url: mounted.url, method: "POST" })).status, 405);
  });
});

test("containment: dot segments, encoded separators, absolute paths and unknown versions are 404", async () => {
  await withStore(async (store) => {
    const hash = versionHash("index.html", files);
    await store.mount({ scopeKey: "task-1", versionHash: hash, entry: "index.html", files });
    const handler = createArtifactProtocolHandler(store);
    const base = `orvlet-artifact://task-1/${hash}`;
    for (const url of [
      `${base}/../../etc/passwd`,
      `${base}/%2e%2e/%2e%2e/etc/passwd`,
      `${base}/..%2fsecret`,
      `${base}/sub%2fapp.js`,
      `orvlet-artifact://task-1/${hash}//etc/passwd`,
      `orvlet-artifact://task-1/${"0".repeat(64)}/index.html`,
      `orvlet-artifact://other-task/${hash}/index.html`,
      `orvlet-artifact://user:pw@task-1/${hash}/index.html`,
      `orvlet-artifact://task-1/${hash}/index.html?x=1`,
      `orvlet-artifact://task-1/index.html`,
      "file:///etc/passwd",
    ]) {
      assert.equal((await handler({ url })).status, 404, url);
    }
    // `new URL` normalizes plain `..` away before the handler sees it; the result stays in scope.
    assert.equal(parseArtifactUrl(`${base}/../../etc/passwd`), null);
  });
});

test("containment: a symlink that leaves the version directory is not served", async () => {
  await withStore(async (store, root) => {
    const hash = versionHash("index.html", files);
    await store.mount({ scopeKey: "task-1", versionHash: hash, entry: "index.html", files });
    const outside = join(root, "outside.txt");
    await writeFile(outside, "secret");
    await symlink(outside, join(root, "mounts", "task-1", hash, "leak.txt"));
    await mkdir(join(root, "mounts", "task-1", hash, "dir"));
    await symlink(root, join(root, "mounts", "task-1", hash, "dir", "up"));
    const handler = createArtifactProtocolHandler(store);
    assert.equal((await handler({ url: `orvlet-artifact://task-1/${hash}/leak.txt` })).status, 404);
    assert.equal((await handler({ url: `orvlet-artifact://task-1/${hash}/dir/up/outside.txt` })).status, 404);
  });
});

test("a mount whose hash does not match its bytes, or with unsafe paths, is refused", async () => {
  await withStore(async (store) => {
    await assert.rejects(
      store.mount({ scopeKey: "t", versionHash: "a".repeat(64), entry: "index.html", files }),
      /does not match/,
    );
    const bad = [{ path: "../index.html", data: encoder.encode("x") }];
    await assert.rejects(
      store.mount({ scopeKey: "t", versionHash: versionHash("../index.html", bad), entry: "../index.html", files: bad }),
      /Invalid artifact entry path/,
    );
    const absolute = [{ path: "/etc/passwd", data: encoder.encode("x") }];
    await assert.rejects(
      store.mount({ scopeKey: "t", versionHash: "b".repeat(64), entry: "index.html", files: absolute }),
    );
  });
});

test("MCP Apps get a scriptless host page, a sandboxed frame and a separate origin per server/resource", async () => {
  await withStore(async (store) => {
    const one = await store.mountMcpApp({ workspaceKey: "/w", serverName: "a", resourceUri: "ui://a/app", html: "<p>A</p>" });
    const two = await store.mountMcpApp({ workspaceKey: "/w", serverName: "b", resourceUri: "ui://a/app", html: "<p>A</p>" });
    assert.notEqual(one.host, two.host);
    assert.match(one.host, /^mcp-[a-f0-9]{40}$/);
    const handler = createArtifactProtocolHandler(store);
    const host = await handler({ url: one.url });
    const page = await host.text();
    assert.match(page, /sandbox="allow-scripts allow-forms"/);
    assert.doesNotMatch(page, /allow-same-origin/);
    assert.match(host.headers.get("Content-Security-Policy") ?? "", /script-src 'none'/);
    const app = await handler({ url: one.url.replace("index.html", "app.html") });
    assert.equal(await app.text(), injectMcpAppDocumentBootstrap("<p>A</p>"));
    assert.match(app.headers.get("Content-Security-Policy") ?? "", /connect-src 'none'/);
    await assert.rejects(
      store.mountMcpApp({ workspaceKey: "/w", serverName: "a", resourceUri: "https://x", html: "" }),
      /ui:\/\//,
    );
  });
});

test("the partition lets through only the artifact scheme and exact approved CDN files", () => {
  const hash = "c".repeat(64);
  const page = `orvlet-artifact://task-1/${hash}/index.html`;
  const cdn = "https://cdn.jsdelivr.net/npm/chart.js@4.5.0/dist/chart.umd.js";
  const lookup = (host: string, version: string) => (host === "task-1" && version === hash ? [cdn] : []);
  assert.equal(decideArtifactPartitionRequest({ url: page, resourceType: "mainFrame" }, lookup), "allow");
  assert.equal(decideArtifactPartitionRequest({ url: "https://example.com/", resourceType: "xhr", pageUrl: page }, lookup), "cancel");
  assert.equal(decideArtifactPartitionRequest({ url: "http://127.0.0.1:11434/", resourceType: "xhr", pageUrl: page }, lookup), "cancel");
  assert.equal(decideArtifactPartitionRequest({ url: "file:///etc/passwd", resourceType: "other", pageUrl: page }, lookup), "cancel");
  assert.equal(decideArtifactPartitionRequest({ url: "data:text/html,x", resourceType: "subFrame", pageUrl: page }, lookup), "cancel");
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "script", pageUrl: page }, lookup), "allow");
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "xhr", pageUrl: page }, lookup), "cancel");
  assert.equal(decideArtifactPartitionRequest({ url: `${cdn}?v=2`, resourceType: "script", pageUrl: page }, lookup), "cancel");
  const otherPage = `orvlet-artifact://task-2/${hash}/index.html`;
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "script", pageUrl: otherPage }, lookup), "cancel");
  const mcpPage = `orvlet-artifact://mcp-${"d".repeat(40)}/${hash}/index.html`;
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "script", pageUrl: mcpPage }, () => [cdn]), "cancel");
});

test("the restricted profile cancels an approved CDN load without an embed exception (row 1496)", () => {
  const hash = "c".repeat(64);
  const page = `orvlet-artifact://task-1/${hash}/index.html`;
  const cdn = "https://cdn.jsdelivr.net/npm/chart.js@4.5.0/dist/chart.umd.js";
  const lookup = () => [cdn];
  const blocked = (url: string) => url === cdn;
  // Approved for the artifact, but the profile blocks the host: cancelled.
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "script", pageUrl: page }, lookup, blocked), "cancel");
  // The artifact scheme itself is never a restricted-embed load.
  assert.equal(decideArtifactPartitionRequest({ url: page, resourceType: "mainFrame" }, lookup, blocked), "allow");
  // With an embed exception (not blocked) the approved load passes again.
  assert.equal(decideArtifactPartitionRequest({ url: cdn, resourceType: "script", pageUrl: page }, lookup, () => false), "allow");
});

test("WebRTC cannot leave the partition: blackhole proxy without loopback bypass, only approved CDN origins bypass", () => {
  assert.equal(ARTIFACT_WEBRTC_IP_HANDLING_POLICY, "disable_non_proxied_udp");
  const empty = buildArtifactProxyConfig([]);
  assert.deepEqual(empty, { mode: "fixed_servers", proxyRules: ARTIFACT_BLACKHOLE_PROXY, proxyBypassRules: "<-loopback>" });
  const config = buildArtifactProxyConfig([
    "https://cdn.jsdelivr.net/npm/a.js",
    "https://cdn.jsdelivr.net/npm/b.js",
    "https://cdn.example.org:8443/x.css",
    "http://127.0.0.1:9/x.js",
    "https://localhost/x.js",
  ]);
  assert.equal(config.proxyBypassRules, "<-loopback>;https://cdn.example.org:8443;https://cdn.jsdelivr.net:443");
});

test("CSP adds approved CDN files only for artifacts; derived documents run no scripts", () => {
  const cdn = "https://cdn.jsdelivr.net/npm/x.js";
  assert.match(buildArtifactContentSecurityPolicy("artifact", [cdn]), /script-src 'self' 'unsafe-inline' https:\/\/cdn\.jsdelivr\.net\/npm\/x\.js/);
  assert.doesNotMatch(buildArtifactContentSecurityPolicy("mcp-app", [cdn]), /jsdelivr/);
  assert.match(buildArtifactContentSecurityPolicy("scriptless"), /script-src 'none'/);
  assert.doesNotMatch(buildArtifactContentSecurityPolicy("artifact", ["http://evil.test/x.js"]), /evil/);
});

test("webview attach policy strips renderer preloads and only MCP host pages get the bridge", () => {
  const hash = "e".repeat(64);
  const prefs: Record<string, unknown> = { preload: "/evil.js", nodeIntegration: true };
  const params: Record<string, string | undefined> = {
    src: `orvlet-artifact://task-1/${hash}/index.html`,
    preload: "file:///evil.js",
    nodeintegration: "true",
    disablewebsecurity: "true",
    allowpopups: "true",
  };
  assert.deepEqual(applyArtifactWebviewAttachPolicy(prefs, params, "/bridge.cjs"), { allow: true });
  assert.equal(prefs.preload, undefined);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.webviewTag, false);
  for (const key of ["preload", "nodeintegration", "disablewebsecurity", "allowpopups"]) {
    assert.equal(params[key], undefined, key);
  }
  const mcpPrefs: Record<string, unknown> = {};
  applyArtifactWebviewAttachPolicy(mcpPrefs, { src: `orvlet-artifact://mcp-${"f".repeat(40)}/${hash}/index.html` }, "/bridge.cjs");
  assert.equal(mcpPrefs.preload, "/bridge.cjs");
  assert.equal(applyArtifactWebviewAttachPolicy({}, { src: "https://example.com" }, "/bridge.cjs").allow, false);
  assert.equal(
    applyArtifactWebviewAttachPolicy({}, { src: `orvlet-artifact://mcp-${"f".repeat(40)}/${hash}/app.html` }, "/b").allow,
    false,
  );
});

test("navigation stays within the artifact's origin; scope hosts are safe labels", () => {
  const hash = "1".repeat(64);
  assert.equal(isArtifactNavigationAllowed(`orvlet-artifact://a/${hash}/x.html`, `orvlet-artifact://a/${hash}/y.html`), true);
  assert.equal(isArtifactNavigationAllowed(`orvlet-artifact://a/${hash}/x.html`, `orvlet-artifact://b/${hash}/y.html`), false);
  assert.equal(isArtifactNavigationAllowed(`orvlet-artifact://a/${hash}/x.html`, "https://example.com"), false);
  assert.equal(resolveArtifactScopeHost("task-1"), "task-1");
  assert.match(resolveArtifactScopeHost("Task_With/Odd Chars"), /^t-[a-f0-9]{40}$/);
  assert.match(resolveArtifactScopeHost("mcp-spoof"), /^t-/);
});
