// Run with: pnpm exec tsx --test tests/live-artifacts.test.ts
// Live artifacts (specs/live-artifacts.md): declaration parsing, the preload relay rules, the
// per-artifact live origin, the live preload attach rule and sandbox escapes (navigation, popups,
// renderer-supplied preloads, network requests) for live pages.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalArtifactManifestJson } from "../packages/shared/src/artifacts.js";
import {
  LIVE_ARTIFACT_REQUEST_TYPE,
  LIVE_ARTIFACT_RESPONSE_TYPE,
  parseLiveArtifactDeclaration,
  relayLiveArtifactHostMessage,
  relayLiveArtifactPageMessage,
} from "../packages/shared/src/liveArtifacts.js";
import { ArtifactMountStore } from "../packages/desktop/src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../packages/desktop/src/main/artifacts/artifactProtocolHandler.js";
import {
  applyArtifactWebviewAttachPolicy,
  decideArtifactPartitionRequest,
  isArtifactNavigationAllowed,
  isLiveArtifactHost,
  resolveArtifactScopeHost,
  resolveLiveArtifactHost,
} from "../packages/desktop/src/main/artifacts/artifactSandboxPolicy.js";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const encoder = new TextEncoder();
const ARTIFACT_ID = "0123456789abcdef01234567";

function versionHash(entry: string, files: Array<{ path: string; data: Uint8Array }>) {
  return sha(
    canonicalArtifactManifestJson({
      entry,
      files: files.map((file) => ({ path: file.path, sha256: sha(file.data), size: file.data.byteLength })),
    }),
  );
}

test("declaration: known capabilities and valid tool names only; none means an ordinary artifact", () => {
  assert.deepEqual(
    parseLiveArtifactDeclaration(
      `<html><head><meta name="orvlet-capabilities" content="state, model tools teleport">
       <meta content='Read Glob bad/name Read' name='orvlet-tools'></head></html>`,
    ),
    { capabilities: ["state", "model", "tools"], tools: ["Read", "Glob"] },
  );
  assert.deepEqual(parseLiveArtifactDeclaration('<meta name="orvlet-capabilities" content="state">'), {
    capabilities: ["state"],
    tools: [],
  });
  // Tools listed without the tools capability are ignored.
  assert.deepEqual(
    parseLiveArtifactDeclaration('<meta name="orvlet-capabilities" content="model"><meta name="orvlet-tools" content="Read">'),
    { capabilities: ["model"], tools: [] },
  );
  assert.equal(parseLiveArtifactDeclaration("<h1>plain</h1>"), null);
  assert.equal(parseLiveArtifactDeclaration('<meta name="orvlet-capabilities" content="network fs">'), null);
  const many = Array.from({ length: 40 }, (_, index) => `T${index}`).join(" ");
  const declared = parseLiveArtifactDeclaration(
    `<meta name="orvlet-capabilities" content="tools"><meta name="orvlet-tools" content="${many}">`,
  );
  assert.equal(declared?.tools.length, 16);
});

test("preload relay: only request envelopes from the page's own window, bounded; only responses back", () => {
  const request = { type: LIVE_ARTIFACT_REQUEST_TYPE, id: 1, method: "state.get", params: { key: "a" } };
  assert.equal(relayLiveArtifactPageMessage({ fromOwnWindow: true, data: request }), JSON.stringify(request));
  assert.equal(relayLiveArtifactPageMessage({ fromOwnWindow: false, data: request }), null, "other frames are dropped");
  assert.equal(relayLiveArtifactPageMessage({ fromOwnWindow: true, data: { jsonrpc: "2.0", method: "x" } }), null);
  assert.equal(relayLiveArtifactPageMessage({ fromOwnWindow: true, data: "string" }), null);
  const big = { ...request, params: { key: "a", value: "x".repeat(70 * 1024) } };
  assert.equal(relayLiveArtifactPageMessage({ fromOwnWindow: true, data: big }), null, "over 64 KiB is dropped");
  // Responses the page forges to itself never reach the host (they are not requests).
  assert.equal(
    relayLiveArtifactPageMessage({ fromOwnWindow: true, data: { type: LIVE_ARTIFACT_RESPONSE_TYPE, id: 1 } }),
    null,
  );
  const response = { type: LIVE_ARTIFACT_RESPONSE_TYPE, id: 1, result: { value: 2 } };
  assert.deepEqual(relayLiveArtifactHostMessage(JSON.stringify(response)), response);
  assert.equal(relayLiveArtifactHostMessage(JSON.stringify(request)), null);
  assert.equal(relayLiveArtifactHostMessage("{not json"), null);
  assert.equal(relayLiveArtifactHostMessage({ type: LIVE_ARTIFACT_RESPONSE_TYPE }), null);
});

test("each live artifact is its own origin; plain task keys never collide with live or MCP hosts", () => {
  const host = resolveLiveArtifactHost("task-1", ARTIFACT_ID);
  assert.match(host, /^live-[a-f0-9]{40}$/);
  assert.ok(isLiveArtifactHost(host));
  assert.notEqual(host, resolveLiveArtifactHost("task-1", "fedcba9876543210fedcba98"));
  assert.notEqual(host, resolveLiveArtifactHost("task-2", ARTIFACT_ID));
  assert.throws(() => resolveLiveArtifactHost("task-1", "../../etc"), /Invalid live artifact id/);
  assert.match(resolveArtifactScopeHost("live-abc"), /^t-/);
  assert.match(resolveArtifactScopeHost("mcp-abc"), /^t-/);
  assert.equal(resolveArtifactScopeHost("task-1"), "task-1");
});

test("a live mount is served from its live origin with the ordinary artifact policy", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-live-mounts-"));
  try {
    const store = new ArtifactMountStore(join(root, "mounts"));
    await store.reset();
    const files = [{ path: "counter.html", data: encoder.encode('<meta name="orvlet-capabilities" content="state">') }];
    const hash = versionHash("counter.html", files);
    const mounted = await store.mount({
      scopeKey: "task-1",
      versionHash: hash,
      entry: "counter.html",
      files,
      live: { artifactId: ARTIFACT_ID },
    });
    assert.equal(mounted.host, resolveLiveArtifactHost("task-1", ARTIFACT_ID));
    const response = await createArtifactProtocolHandler(store)({ url: mounted.url });
    assert.equal(response.status, 200);
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    for (const directive of ["default-src 'none'", "connect-src 'self'", "frame-src 'none'", "worker-src 'none'", "form-action 'none'"]) {
      assert.ok(csp.includes(directive), `missing ${directive}`);
    }
    await assert.rejects(
      store.mount({ scopeKey: "task-1", versionHash: hash, entry: "counter.html", files, live: { artifactId: "nope" } }),
      /Invalid live artifact id/,
    );
    await assert.rejects(
      store.mount({ scopeKey: "task-1", versionHash: hash, entry: "counter.html", files, scriptless: true, live: { artifactId: ARTIFACT_ID } }),
      /Invalid live artifact mount/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only live hosts get Main's live preload; renderer preloads and popups are removed", () => {
  const liveHost = resolveLiveArtifactHost("task-1", ARTIFACT_ID);
  const hash = "a".repeat(64);
  const prefs: Record<string, unknown> = { preload: "/evil/preload.js", nodeIntegration: true, webviewTag: true };
  const params: Record<string, string | undefined> = {
    src: `orvlet-artifact://${liveHost}/${hash}/index.html`,
    preload: "file:///evil.js",
    allowpopups: "true",
    nodeintegration: "true",
  };
  const decision = applyArtifactWebviewAttachPolicy(prefs, params, "/main/mcp.cjs", "/main/live.cjs");
  assert.deepEqual(decision, { allow: true });
  assert.equal(prefs.preload, "/main/live.cjs");
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.webviewTag, false);
  assert.equal(params.allowpopups, undefined);
  assert.equal(params.preload, undefined);
  // An ordinary artifact keeps no preload, even with the live preload available.
  const plain: Record<string, unknown> = {};
  applyArtifactWebviewAttachPolicy(plain, { src: `orvlet-artifact://task-1/${hash}/index.html` }, "/main/mcp.cjs", "/main/live.cjs");
  assert.equal(plain.preload, undefined);
  // Without the live preload a live guest is refused rather than attached without its bridge rules.
  assert.equal(
    applyArtifactWebviewAttachPolicy({}, { src: `orvlet-artifact://${liveHost}/${hash}/index.html` }, "/main/mcp.cjs").allow,
    false,
  );
  // Anything that is not an artifact URL is refused.
  assert.equal(applyArtifactWebviewAttachPolicy({}, { src: "https://example.com/" }, "/m", "/l").allow, false);
});

test("escape attempts from a live page: navigation away and network requests are refused", () => {
  const liveHost = resolveLiveArtifactHost("task-1", ARTIFACT_ID);
  const hash = "b".repeat(64);
  const page = `orvlet-artifact://${liveHost}/${hash}/index.html`;
  assert.equal(isArtifactNavigationAllowed(page, "https://example.com/"), false);
  assert.equal(isArtifactNavigationAllowed(page, "file:///etc/passwd"), false);
  assert.equal(isArtifactNavigationAllowed(page, `orvlet-artifact://task-1/${hash}/index.html`), false, "another origin");
  assert.equal(
    isArtifactNavigationAllowed(page, `orvlet-artifact://${resolveLiveArtifactHost("task-1", "fedcba9876543210fedcba98")}/${hash}/index.html`),
    false,
    "another live artifact",
  );
  assert.equal(isArtifactNavigationAllowed(page, `orvlet-artifact://${liveHost}/${hash}/other.html`), true);
  const none = () => [] as string[];
  for (const url of ["https://example.com/data", "http://127.0.0.1:8080/", "ws://127.0.0.1/", "file:///etc/hosts"]) {
    assert.equal(decideArtifactPartitionRequest({ url, resourceType: "xhr", pageUrl: page }, none), "cancel", url);
  }
});
