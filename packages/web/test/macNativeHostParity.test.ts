import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BROWSER_GUEST_BRIDGE_METHODS,
  BROWSER_GUEST_PERMISSIONS,
  createNativeMacBrowserGuestController,
  hasBrowserGuestBridgeCapability,
  hasRemoteWorkspaceRuntimeCapability,
  isExactIpv4LoopbackOrigin,
  resolveMacDesktopRuntimeCapabilities,
  validateBrowserGuestUrl,
  type NativeMacGuestWindow,
  type RawNativeMacGuestBridge,
} from "../src/nativeMacBridgeBrowserGuest.js";

const WORKBENCH_ORIGIN = "http://127.0.0.1:51234";

function createMockGuestBridge(options?: {
  capabilities?: RawNativeMacGuestBridge["capabilities"];
  methods?: readonly string[];
  supports?: (method: string) => boolean;
  onInvoke?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const bridge: RawNativeMacGuestBridge = {
    invoke: async (method, params) => {
      calls.push({ method, params });
      if (options?.onInvoke) {
        return await options.onInvoke(method, params);
      }
      return { ok: true, guestId: params.guestId };
    },
    subscribe: () => () => {},
    ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options?.methods ? { methods: options.methods } : {}),
    ...(options?.supports ? { supports: options.supports } : {}),
  };
  const source: NativeMacGuestWindow = {
    __orvletMacBridge: bridge,
    location: { origin: WORKBENCH_ORIGIN },
  };
  return { bridge, source, calls };
}

test("runtime capability gating keeps plain browser web and non-loopback origins strictly disabled", () => {
  // Plain browser web NEVER enables embeddedBrowser or remoteWorkspaces, regardless of server hints or origin.
  assert.deepEqual(
    resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: false,
      source: { location: { origin: WORKBENCH_ORIGIN } },
      serverCapabilities: { nativeMacHost: true, remoteWorkspaces: true, embeddedBrowser: true },
    }),
    { supportsEmbeddedBrowser: false, allowRemoteWorkspace: false },
  );

  // Even inside OrvletMac, non-exact-127.0.0.1 origins fail closed.
  const full = createMockGuestBridge({
    capabilities: { embeddedBrowser: true, remoteWorkspaces: true },
  });
  for (const origin of [
    undefined,
    "",
    "https://app.example.com",
    "http://localhost:51234",
    "http://[::1]:51234",
    "https://127.0.0.1:51234",
    "http://127.0.0.1",
    "http://user:pass@127.0.0.1:51234",
    "file:///",
  ]) {
    assert.equal(isExactIpv4LoopbackOrigin(origin), false, `Expected invalid loopback origin: ${String(origin)}`);
    assert.deepEqual(
      resolveMacDesktopRuntimeCapabilities({
        isMacDesktop: true,
        source: full.source,
        origin,
        serverCapabilities: { nativeMacHost: true, remoteWorkspaces: true },
      }),
      { supportsEmbeddedBrowser: false, allowRemoteWorkspace: false },
    );
  }
  assert.equal(isExactIpv4LoopbackOrigin(WORKBENCH_ORIGIN), true);

  // OrvletMac without narrow capabilities (Wave 1 bridge) stays fail-closed for both features.
  const wave1 = createMockGuestBridge();
  assert.equal(hasBrowserGuestBridgeCapability(wave1.source), false);
  assert.equal(hasRemoteWorkspaceRuntimeCapability(wave1.source), false);
  assert.deepEqual(
    resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: true,
      source: wave1.source,
      origin: WORKBENCH_ORIGIN,
    }),
    { supportsEmbeddedBrowser: false, allowRemoteWorkspace: false },
  );

  // Partial guest methods (missing browserGuestDestroy) stay disabled.
  const partialGuest = createMockGuestBridge({
    methods: ["browserGuestCreate", "browserGuestNavigate"],
  });
  assert.equal(hasBrowserGuestBridgeCapability(partialGuest.source), false);

  // Full Swift guest methods enable embeddedBrowser only, keeping remoteWorkspaces gated independently.
  const guestOnly = createMockGuestBridge({
    methods: [...BROWSER_GUEST_BRIDGE_METHODS],
  });
  assert.deepEqual(
    resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: true,
      source: guestOnly.source,
      origin: WORKBENCH_ORIGIN,
    }),
    { supportsEmbeddedBrowser: true, allowRemoteWorkspace: false },
  );

  // Narrow remote-workspace capability via authenticated native-Mac server or bridge enables allowRemoteWorkspace.
  assert.deepEqual(
    resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: true,
      source: guestOnly.source,
      origin: WORKBENCH_ORIGIN,
      serverCapabilities: { nativeMacHost: true, remoteWorkspaces: true },
    }),
    { supportsEmbeddedBrowser: true, allowRemoteWorkspace: true },
  );

  // Explicit server-side remoteWorkspaces: false overrides bridge hints fail-closed.
  assert.deepEqual(
    resolveMacDesktopRuntimeCapabilities({
      isMacDesktop: true,
      source: full.source,
      origin: WORKBENCH_ORIGIN,
      serverCapabilities: { nativeMacHost: true, remoteWorkspaces: false },
    }),
    { supportsEmbeddedBrowser: true, allowRemoteWorkspace: false },
  );
});

test("validateBrowserGuestUrl allows http/https and rejects file:, javascript:, orvlet:, credentials, and workbench loopback origin", () => {
  // Allowed URLs (external http/https and non-workbench local dev server).
  assert.deepEqual(validateBrowserGuestUrl("https://example.com/docs?tab=1", WORKBENCH_ORIGIN), {
    ok: true,
    url: "https://example.com/docs?tab=1",
    origin: "https://example.com",
  });
  assert.deepEqual(validateBrowserGuestUrl("http://127.0.0.1:3000/preview", WORKBENCH_ORIGIN), {
    ok: true,
    url: "http://127.0.0.1:3000/preview",
    origin: "http://127.0.0.1:3000",
  });

  // Blocked schemes.
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "orvlet://shortcuts/ask?prompt=hi",
    "data:text/html,<h1>hi</h1>",
    "blob:http://127.0.0.1:51234/1234",
    "about:blank",
    "ftp://example.com/file",
  ]) {
    const res = validateBrowserGuestUrl(url, WORKBENCH_ORIGIN);
    assert.equal(res.ok, false, `Expected blocked scheme for ${url}`);
    if (!res.ok) assert.equal(res.reason, "blocked_scheme");
  }

  // Blocked embedded credentials.
  for (const url of [
    "https://user:secret@example.com/",
    "https://user@example.com/",
    "https://@example.com/",
  ]) {
    const res = validateBrowserGuestUrl(url, WORKBENCH_ORIGIN);
    assert.equal(res.ok, false, `Expected blocked credentials for ${url}`);
    if (!res.ok) assert.equal(res.reason, "blocked_credentials");
  }

  // Blocked workbench loopback Host origin and loopback aliases targeting the workbench port.
  for (const url of [
    "http://127.0.0.1:51234/",
    "http://127.0.0.1:51234/api/server-info",
    "https://127.0.0.1:51234/",
    "http://localhost:51234/",
    "http://[::1]:51234/",
    "http://0.0.0.0:51234/",
  ]) {
    const res = validateBrowserGuestUrl(url, WORKBENCH_ORIGIN);
    assert.equal(res.ok, false, `Expected blocked workbench origin for ${url}`);
    if (!res.ok) assert.equal(res.reason, "blocked_origin");
  }

  // Unknown workbenchOrigin fails closed for all loopback addresses.
  const unknownLoopback = validateBrowserGuestUrl("http://127.0.0.1:3000/");
  assert.equal(unknownLoopback.ok, false);
  if (!unknownLoopback.ok) assert.equal(unknownLoopback.reason, "blocked_origin");

  // Invalid / control-character / backslash URLs.
  for (const url of ["", " https://example.com", "https://example.com/\nfoo", "https://example.com\\evil"]) {
    const res = validateBrowserGuestUrl(url, WORKBENCH_ORIGIN);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "invalid_url");
  }
});

test("nativeMacBridgeBrowserGuest isolates ephemeral/per-site stores, zeroes workbench bridge access, and uses exact Swift wire names", async () => {
  let seq = 0;
  const { source, calls } = createMockGuestBridge({
    methods: [...BROWSER_GUEST_BRIDGE_METHODS],
  });
  const controller = createNativeMacBrowserGuestController({
    ownerWindowId: "win-main",
    documentGeneration: 1,
    source,
    workbenchOrigin: WORKBENCH_ORIGIN,
    createGuestId: () => `guest-${++seq}`,
  });

  assert.equal(controller.isSupported(), true);

  // Blocked URLs never reach the Swift bridge.
  const blockedWorkbench = await controller.create({ url: `${WORKBENCH_ORIGIN}/api/server-info` });
  assert.equal(blockedWorkbench.ok, false);
  if (!blockedWorkbench.ok) assert.equal(blockedWorkbench.reason, "blocked_origin");
  const blockedJs = await controller.create({ url: "javascript:window.__orvletMacBridge" });
  assert.equal(blockedJs.ok, false);
  if (!blockedJs.ok) assert.equal(blockedJs.reason, "blocked_scheme");
  assert.equal(calls.length, 0);

  // Default ephemeral guest creation sends exact wire payload with zero bridge/cookie sharing.
  const ephemeral = await controller.create({ url: "https://example.com/start" });
  assert.equal(ephemeral.ok, true);
  assert.ok(ephemeral.ok);
  assert.equal(ephemeral.guestId, "guest-1");
  assert.equal(ephemeral.dataStoreMode, "ephemeral");
  assert.equal(ephemeral.profileId, "ephemeral:guest-1");
  assert.deepEqual(calls[0], {
    method: "browserGuestCreate",
    params: {
      guestId: "guest-1",
      url: "https://example.com/start",
      ownerWindowId: "win-main",
      documentGeneration: 1,
      dataStoreMode: "ephemeral",
      profileId: "ephemeral:guest-1",
      workbenchBridgeAccess: false,
      shareWorkbenchCookies: false,
      defaultPermissionPolicy: "deny",
    },
  });

  // Per-site isolated profile creation.
  const perSite = await controller.create({
    url: "https://docs.example.org/guide",
    dataStoreMode: "per-site",
  });
  assert.equal(perSite.ok, true);
  assert.ok(perSite.ok);
  assert.equal(perSite.dataStoreMode, "per-site");
  assert.equal(perSite.profileId, "site:https_docs.example.org");
  assert.equal(calls[1]?.params.workbenchBridgeAccess, false);
  assert.equal(calls[1]?.params.shareWorkbenchCookies, false);

  // Navigate blocks disallowed targets and forwards allowed targets via exact wire name.
  const badNav = await controller.navigate({ guestId: "guest-1", url: "file:///etc/hosts" });
  assert.equal(badNav.ok, false);
  if (!badNav.ok) assert.equal(badNav.reason, "blocked_scheme");
  assert.equal(calls.length, 2);

  const okNav = await controller.navigate({ guestId: "guest-1", url: "https://example.com/next" });
  assert.equal(okNav.ok, true);
  assert.deepEqual(calls[2], {
    method: "browserGuestNavigate",
    params: {
      guestId: "guest-1",
      url: "https://example.com/next",
      ownerWindowId: "win-main",
      documentGeneration: 1,
    },
  });

  // Destroy invokes exact wire name and removes guest from tracking.
  const destroyed = await controller.destroy({ guestId: "guest-1" });
  assert.deepEqual(destroyed, { ok: true, guestId: "guest-1" });
  assert.deepEqual(calls[3], {
    method: "browserGuestDestroy",
    params: {
      guestId: "guest-1",
      ownerWindowId: "win-main",
      documentGeneration: 1,
    },
  });
  const navAfterDestroy = await controller.navigate({
    guestId: "guest-1",
    url: "https://example.com/after",
  });
  assert.equal(navAfterDestroy.ok, false);
  if (!navAfterDestroy.ok) assert.equal(navAfterDestroy.reason, "unknown_guest");
});

test("nativeMacBridgeBrowserGuest enforces owner-window & document-generation fencing, in-flight race cleanup, and teardown", async () => {
  let resolveSlowCreate: ((value: unknown) => void) | null = null;
  const { source, calls } = createMockGuestBridge({
    methods: [...BROWSER_GUEST_BRIDGE_METHODS],
    onInvoke: (method, params) => {
      if (method === "browserGuestCreate" && params.url === "https://slow.example.com/") {
        return new Promise((resolve) => {
          resolveSlowCreate = resolve;
        });
      }
      return { ok: true, guestId: params.guestId };
    },
  });

  let liveOwner = "win-1";
  let liveGeneration = 1;
  let seq = 0;
  const controller = createNativeMacBrowserGuestController({
    ownerWindowId: "win-1",
    documentGeneration: 1,
    source,
    workbenchOrigin: WORKBENCH_ORIGIN,
    getCurrentOwnerWindowId: () => liveOwner,
    getCurrentDocumentGeneration: () => liveGeneration,
    createGuestId: () => `g-${++seq}`,
  });

  const created = await controller.create({ url: "https://example.com/" });
  assert.ok(created.ok);

  // Stale explicit owner or generation is refused without invoking bridge.
  const callCountBeforeStale = calls.length;
  const staleOwnerCall = await controller.navigate({
    guestId: created.guestId,
    url: "https://example.com/a",
    ownerWindowId: "win-other",
  });
  assert.deepEqual(staleOwnerCall, { ok: false, reason: "stale_owner" });

  const staleGenCall = await controller.navigate({
    guestId: created.guestId,
    url: "https://example.com/a",
    documentGeneration: 99,
  });
  assert.deepEqual(staleGenCall, { ok: false, reason: "stale_generation" });
  assert.equal(calls.length, callCountBeforeStale);

  // In-flight create that becomes stale before settling automatically destroys the orphaned native guest.
  const inflight = controller.create({ url: "https://slow.example.com/" });
  assert.ok(resolveSlowCreate);
  liveGeneration = 2;
  controller.advanceGeneration(2);
  resolveSlowCreate({ ok: true, guestId: "g-2" });
  const inflightResult = await inflight;
  assert.deepEqual(inflightResult, { ok: false, reason: "stale_generation" });
  assert.deepEqual(calls.at(-1), {
    method: "browserGuestDestroy",
    params: { guestId: "g-2", ownerWindowId: "win-1", documentGeneration: 1 },
  });

  // Previous generation guest can no longer navigate.
  assert.deepEqual(
    await controller.navigate({ guestId: created.guestId, url: "https://example.com/b" }),
    { ok: false, reason: "stale_generation" },
  );

  // Create a generation-2 guest, then change owner window -> rejected as stale_owner.
  const gen2Guest = await controller.create({ url: "https://gen2.example.com/" });
  assert.ok(gen2Guest.ok);
  liveOwner = "win-2";
  controller.transferOwner("win-2");
  assert.deepEqual(
    await controller.navigate({ guestId: gen2Guest.guestId, url: "https://gen2.example.com/next" }),
    { ok: false, reason: "stale_owner" },
  );

  // Teardown destroys all remaining active guests and permanently fences the controller.
  const callsBeforeTeardown = calls.length;
  await controller.teardown();
  assert.equal(controller.disposed, true);
  assert.equal(controller.isSupported(), false);
  const teardownDestroyCalls = calls.slice(callsBeforeTeardown).filter((c) => c.method === "browserGuestDestroy");
  assert.equal(teardownDestroyCalls.length, 2);

  assert.deepEqual(await controller.create({ url: "https://after.example.com/" }), {
    ok: false,
    reason: "disposed",
  });
  assert.deepEqual(await controller.destroy({ guestId: gen2Guest.guestId }), {
    ok: false,
    reason: "disposed",
  });
});

test("nativeMacBridgeBrowserGuest default-denies all permissions unless explicitly approved for a fenced guest", async () => {
  const { source } = createMockGuestBridge({
    methods: [...BROWSER_GUEST_BRIDGE_METHODS],
  });

  // 1. No permissionGate configured -> default-deny for every permission kind.
  const defaultDenyController = createNativeMacBrowserGuestController({
    ownerWindowId: "win-perm",
    documentGeneration: 1,
    source,
    workbenchOrigin: WORKBENCH_ORIGIN,
    createGuestId: () => "g-default",
  });
  const g1 = await defaultDenyController.create({ url: "https://app.example.com/" });
  assert.ok(g1.ok);

  for (const permission of BROWSER_GUEST_PERMISSIONS) {
    assert.deepEqual(
      await defaultDenyController.requestPermission({
        guestId: g1.guestId,
        permission,
        origin: "https://app.example.com",
      }),
      { granted: false, permission, reason: "denied_by_default" },
    );
  }
  assert.deepEqual(
    await defaultDenyController.requestPermission({
      guestId: g1.guestId,
      permission: "clipboard-all",
      origin: "https://app.example.com",
    }),
    { granted: false, permission: "clipboard-all", reason: "invalid_permission" },
  );

  // 2. Explicit permissionGate approves only chosen permission/origin and still enforces URL & generation fences.
  const gatedController = createNativeMacBrowserGuestController({
    ownerWindowId: "win-perm",
    documentGeneration: 1,
    source,
    workbenchOrigin: WORKBENCH_ORIGIN,
    createGuestId: () => "g-gated",
    permissionGate: async ({ permission, origin }) =>
      permission === "downloads" && origin === "https://trusted.example.com",
  });
  const g2 = await gatedController.create({ url: "https://trusted.example.com/" });
  assert.ok(g2.ok);

  assert.deepEqual(
    await gatedController.requestPermission({
      guestId: g2.guestId,
      permission: "downloads",
      origin: "https://trusted.example.com/file.zip",
    }),
    { granted: true, permission: "downloads", origin: "https://trusted.example.com" },
  );
  assert.deepEqual(
    await gatedController.requestPermission({
      guestId: g2.guestId,
      permission: "camera",
      origin: "https://trusted.example.com",
    }),
    { granted: false, permission: "camera", reason: "denied_by_policy" },
  );
  // Blocked origin is refused even before invoking the policy gate.
  assert.deepEqual(
    await gatedController.requestPermission({
      guestId: g2.guestId,
      permission: "downloads",
      origin: WORKBENCH_ORIGIN,
    }),
    { granted: false, permission: "downloads", reason: "blocked_origin" },
  );
  // Stale generation refuses permission requests.
  gatedController.advanceGeneration();
  assert.deepEqual(
    await gatedController.requestPermission({
      guestId: g2.guestId,
      permission: "downloads",
      origin: "https://trusted.example.com",
    }),
    { granted: false, permission: "downloads", reason: "stale_generation" },
  );
});

test("nativeMacBridgeBrowserGuest fails closed cleanly with { ok: false, reason: 'unsupported' } when Swift primitives are absent", async () => {
  // 1. No __orvletMacBridge at all (plain web browser).
  const noBridge = createNativeMacBrowserGuestController({
    ownerWindowId: "win-web",
    documentGeneration: 1,
    source: { location: { origin: WORKBENCH_ORIGIN } },
    workbenchOrigin: WORKBENCH_ORIGIN,
  });
  assert.equal(noBridge.isSupported(), false);
  assert.deepEqual(await noBridge.create({ url: "https://example.com/" }), {
    ok: false,
    reason: "unsupported",
  });

  // 2. Wave 1 Swift bridge that rejects unknown methods with "Unknown native method.".
  const wave1 = createMockGuestBridge({
    onInvoke: async () => {
      throw new Error("Unknown native method.");
    },
  });
  const wave1Controller = createNativeMacBrowserGuestController({
    ownerWindowId: "win-mac",
    documentGeneration: 1,
    source: wave1.source,
    workbenchOrigin: WORKBENCH_ORIGIN,
  });
  assert.equal(wave1Controller.isSupported(), false);
  assert.deepEqual(await wave1Controller.create({ url: "https://example.com/" }), {
    ok: false,
    reason: "unsupported",
  });

  // 3. Bridge explicitly declares browserGuestCreate unsupported via supports().
  const partial = createMockGuestBridge({
    supports: () => false,
  });
  const partialController = createNativeMacBrowserGuestController({
    ownerWindowId: "win-mac",
    documentGeneration: 1,
    source: partial.source,
    workbenchOrigin: WORKBENCH_ORIGIN,
  });
  assert.deepEqual(await partialController.create({ url: "https://example.com/" }), {
    ok: false,
    reason: "unsupported",
  });
  assert.equal(partial.calls.length, 0);
});

test("packages/web/src/main.tsx wires supportsEmbeddedBrowser and allowRemoteWorkspace through narrow runtime capability gating", () => {
  const mainSource = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(mainSource, /resolveMacDesktopRuntimeCapabilities/u);
  assert.match(mainSource, /supportsEmbeddedBrowser=\{runtimeCapabilities\.supportsEmbeddedBrowser\}/u);
  assert.match(mainSource, /allowRemoteWorkspace=\{runtimeCapabilities\.allowRemoteWorkspace\}/u);
  assert.doesNotMatch(mainSource, /supportsEmbeddedBrowser=\{true\}/u);
  assert.doesNotMatch(mainSource, /allowRemoteWorkspace=\{true\}/u);
});
