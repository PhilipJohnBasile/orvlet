// CPU-only verification for row #3319 (specs/browser-local-servers.md):
// 1. Signed per-directory HMAC local HTML preview (`orvlet-local-preview:`), secret/dotfile
//    blocklist, symlink/hardlink/FIFO defenses, response size cap, sandbox CSP, Range/HEAD,
//    TTL expiry, revocation, per-origin isolation, and navigation policy rewriting.
// 2. Main-side DPR-safe cropped guest capture & PDF export with host ownership enforcement,
//    bounded deadlines, and LATE_CAPTURE_RELEASE_MS safety release.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface FakeWindow {
  id: number;
  webContents: FakeSender;
  isDestroyed: () => boolean;
}
interface FakeSender {
  id: number;
  mainFrame: object;
  isDestroyed: () => boolean;
}
interface FakeGuest {
  id: number;
  session: FakeSession;
  hostWebContents: FakeSender | null;
  destroyed: boolean;
  loadedUrls: string[];
  listeners: Map<string, Set<() => void>>;
  isDestroyed: () => boolean;
  loadURL: (url: string) => Promise<void>;
  once: (event: "destroyed", listener: () => void) => void;
  removeListener: (event: "destroyed", listener: () => void) => void;
  emitDestroyed: () => void;
  capturePage: () => Promise<{
    getSize: () => { width: number; height: number };
    crop: (rect: { x: number; y: number; width: number; height: number }) => {
      getSize: () => { width: number; height: number };
      crop: (r: { x: number; y: number; width: number; height: number }) => never;
      toPNG: () => Uint8Array;
    };
    toPNG: () => Uint8Array;
  }>;
  printToPDF?: (options: Record<string, unknown>) => Promise<Uint8Array>;
}
interface FakeSession {
  handlers: Map<string, (req: Request) => Promise<Response> | Response>;
  protocol: {
    handle: (scheme: string, handler: (req: Request) => Promise<Response> | Response) => void;
  };
}

const ipcHandlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown> | unknown>();
const windowsBySender = new Map<object, FakeWindow>();
const guestsById = new Map<number, FakeGuest>();

mock.module("electron", {
  namedExports: {
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown> | unknown) => {
        ipcHandlers.set(channel, handler);
      },
      removeHandler: (channel: string) => {
        ipcHandlers.delete(channel);
      },
      on: () => undefined,
    },
    BrowserWindow: {
      fromWebContents: (sender: object) => windowsBySender.get(sender) ?? null,
    },
    webContents: {
      fromId: (id: number) => guestsById.get(id),
    },
  },
});

const {
  BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL,
  BROWSER_LOCAL_PREVIEW_PRIVILEGES,
  BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL,
  ORVLET_LOCAL_PREVIEW_SCHEME,
  createBrowserLocalPreview,
  decodeBrowserLocalPreviewSourceUrl,
  installBrowserLocalPreview,
  isBlockedPreviewPath,
} = await import("../src/main/browser-local-preview/index.js");
const {
  isAllowedEmbeddedBrowserNewWindowUrl,
  isAllowedEmbeddedBrowserUrl,
  isAllowedLocalHtmlFileUrl,
  isSignedLocalPreviewActive,
  isSignedLocalPreviewUrl,
  resolveEmbeddedBrowserNavigationUrl,
  setActiveBrowserLocalPreviewResolver,
} = await import("../src/main/embeddedBrowserNavigationPolicy.js");
const {
  CAPTURE_BROWSER_GUEST_PAGE_CHANNEL,
  createBrowserGuestPageCaptureHandler,
  registerDesktopCaptureBrowserGuestPageIpcHandler,
  resolveGuestCaptureCropRect,
} = await import("../src/main/desktopCaptureBrowserGuestPage.js");

function makeSession(): FakeSession {
  const handlers = new Map<string, (req: Request) => Promise<Response> | Response>();
  return {
    handlers,
    protocol: {
      handle: (scheme, handler) => {
        handlers.set(scheme, handler);
      },
    },
  };
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n%mock-pdf\n");

function makeNativeImage(width: number, height: number, png: Uint8Array = PNG_BYTES) {
  const crops: Array<{ x: number; y: number; width: number; height: number }> = [];
  const image = {
    crops,
    getSize: () => ({ width, height }),
    crop: (rect: { x: number; y: number; width: number; height: number }) => {
      crops.push(rect);
      return {
        getSize: () => ({ width: rect.width, height: rect.height }),
        crop: () => { throw new Error("unexpected nested crop"); },
        toPNG: () => Uint8Array.from([...png, rect.x & 0xff, rect.width & 0xff]),
      };
    },
    toPNG: () => png,
  };
  return image;
}

function makeFakeGuest(options: {
  id: number;
  host: FakeSender | null;
  session?: FakeSession;
  capturePage?: FakeGuest["capturePage"];
  printToPDF?: FakeGuest["printToPDF"];
}): FakeGuest {
  const listeners = new Map<string, Set<() => void>>();
  const guest: FakeGuest = {
    id: options.id,
    session: options.session ?? makeSession(),
    hostWebContents: options.host,
    destroyed: false,
    loadedUrls: [],
    listeners,
    isDestroyed: () => guest.destroyed,
    loadURL: async (url: string) => {
      guest.loadedUrls.push(url);
    },
    once: (event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    emitDestroyed: () => {
      guest.destroyed = true;
      for (const listener of [...(listeners.get("destroyed") ?? [])]) {
        listeners.get("destroyed")?.delete(listener);
        listener();
      }
    },
    capturePage: options.capturePage ?? (async () => makeNativeImage(1000, 800)),
    ...(options.printToPDF ? { printToPDF: options.printToPDF } : {}),
  };
  return guest;
}

test("signed local preview serves authorized HTML/subresources with per-origin isolation, security headers, Range, and HEAD", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-preview-3319-"));
  try {
    const dirA = join(root, "site a");
    const dirB = join(root, "site b");
    await mkdir(join(dirA, "assets"), { recursive: true });
    await mkdir(dirB, { recursive: true });

    const htmlA = join(dirA, "index.html");
    const cssA = join(dirA, "assets", "style.css");
    const svgA = join(dirA, "assets", "icon.svg");
    const binA = join(dirA, "assets", "data.txt");
    const htmlB = join(dirB, "index.html");

    await writeFile(htmlA, "<!doctype html><h1>Hello A</h1>", "utf8");
    await writeFile(cssA, "body { color: navy; }", "utf8");
    await writeFile(svgA, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    await writeFile(binA, "0123456789ABCDEF", "utf8");
    await writeFile(htmlB, "<!doctype html><h1>Hello B</h1>", "utf8");

    assert.equal(BROWSER_LOCAL_PREVIEW_PRIVILEGES.scheme, ORVLET_LOCAL_PREVIEW_SCHEME);
    assert.equal(BROWSER_LOCAL_PREVIEW_PRIVILEGES.privileges.stream, true);

    const preview = createBrowserLocalPreview();
    const signedA = await preview.resolveNavigation(`${pathToFileURL(htmlA).href}?v=1#top`);
    const signedB = await preview.resolveNavigation(pathToFileURL(htmlB).href);

    const urlA = new URL(signedA);
    const urlB = new URL(signedB);
    assert.equal(urlA.protocol, `${ORVLET_LOCAL_PREVIEW_SCHEME}:`);
    assert.match(urlA.hostname, /^[a-f0-9]{64}$/u);
    assert.notEqual(urlA.hostname, urlB.hostname, "two previewed directories must have distinct HMAC origin hosts");
    assert.equal(decodeBrowserLocalPreviewSourceUrl(signedA), `${pathToFileURL(htmlA).href}?v=1#top`);

    assert.deepEqual(preview.verifiedResources?.(signedA, [signedA]), [], "authorization is not a served document");
    // Serve HTML
    const resHtml = await preview.respond(new Request(signedA));
    assert.equal(resHtml.status, 200);
    assert.equal(resHtml.headers.get("content-type"), "text/html");
    assert.equal(resHtml.headers.get("x-content-type-options"), "nosniff");
    assert.equal(resHtml.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(resHtml.headers.get("content-security-policy"), null, "HTML pages run same-origin resources normally");
    assert.equal(await resHtml.text(), "<!doctype html><h1>Hello A</h1>");

    // Serve SVG & non-HTML subresources with restrictive sandbox CSP
    const svgUrl = new URL("assets/icon.svg", signedA).href;
    const resSvg = await preview.respond(new Request(svgUrl));
    assert.equal(resSvg.status, 200);
    assert.equal(resSvg.headers.get("content-type"), "image/svg+xml");
    assert.match(resSvg.headers.get("content-security-policy") ?? "", /sandbox/u);
    assert.match(resSvg.headers.get("content-security-policy") ?? "", /default-src 'none'/u);

    const cssUrl = new URL("assets/style.css", signedA).href;
    const resCss = await preview.respond(new Request(cssUrl));
    assert.equal(resCss.status, 200);
    assert.equal(resCss.headers.get("content-type"), "text/css");
    assert.equal(resCss.headers.get("content-security-policy"), "default-src 'none'; sandbox");

    // HEAD support
    const txtUrl = new URL("assets/data.txt", signedA).href;
    const resHead = await preview.respond(new Request(txtUrl, { method: "HEAD" }));
    assert.equal(resHead.status, 200);
    assert.equal(resHead.headers.get("content-length"), "16");
    assert.equal(resHead.headers.get("accept-ranges"), "bytes");
    assert.equal(await resHead.text(), "");
    const other = await preview.respond(new Request(signedB));
    await other.arrayBuffer();
    assert.deepEqual(preview.verifiedResources?.(signedA, [
      signedA, signedB, txtUrl, cssUrl + "#anchor", cssUrl, pathToFileURL(cssA).href, pathToFileURL(htmlB).href,
    ]), [pathToFileURL(htmlA).href, pathToFileURL(cssA).href], "ignore other origins, raw paths and HEAD-only loads");
    assert.deepEqual(preview.verifiedResources?.(pathToFileURL(htmlA).href, [cssUrl]), []);

    // Visiting hundreds of distinct assets must not evict the document from the watch set.
    for (let i = 0; i < 514; i++) {
      const asset = "assets/asset-" + i + ".css";
      await writeFile(join(dirA, asset), "");
      const response = await preview.respond(new Request(new URL(asset, signedA)));
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    const last = new URL("assets/asset-513.css", signedA).href;
    assert.deepEqual(preview.verifiedResources?.(signedA, [cssUrl, last]), [
      pathToFileURL(htmlA).href, pathToFileURL(join(dirA, "assets/asset-513.css")).href,
    ], "the HTML and newest asset remain verified, while older assets expire");

    // HTTP Range support: explicit range, open-ended range, suffix range, HEAD+Range, unsatisfiable 416
    const resRange1 = await preview.respond(new Request(txtUrl, { headers: { Range: "bytes=2-5" } }));
    assert.equal(resRange1.status, 206);
    assert.equal(resRange1.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(resRange1.headers.get("content-length"), "4");
    assert.equal(await resRange1.text(), "2345");

    const resRangeTail = await preview.respond(new Request(txtUrl, { headers: { Range: "bytes=12-" } }));
    assert.equal(resRangeTail.status, 206);
    assert.equal(resRangeTail.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await resRangeTail.text(), "CDEF");

    const resRangeSuffix = await preview.respond(new Request(txtUrl, { headers: { Range: "bytes=-3" } }));
    assert.equal(resRangeSuffix.status, 206);
    assert.equal(resRangeSuffix.headers.get("content-range"), "bytes 13-15/16");
    assert.equal(await resRangeSuffix.text(), "DEF");

    const resHeadRange = await preview.respond(new Request(txtUrl, { method: "HEAD", headers: { Range: "bytes=0-3" } }));
    assert.equal(resHeadRange.status, 206);
    assert.equal(resHeadRange.headers.get("content-range"), "bytes 0-3/16");
    assert.equal(resHeadRange.headers.get("content-length"), "4");
    assert.equal(await resHeadRange.text(), "");

    const res416 = await preview.respond(new Request(txtUrl, { headers: { Range: "bytes=50-60" } }));
    assert.equal(res416.status, 416);
    assert.equal(res416.headers.get("content-range"), "bytes */16");

    const resPost = await preview.respond(new Request(txtUrl, { method: "POST" }));
    assert.equal(resPost.status, 405);

    // Cross-origin token swap and forged token must be rejected
    const forgedSwap = `${ORVLET_LOCAL_PREVIEW_SCHEME}://${urlA.hostname}${urlB.pathname}`;
    assert.equal((await preview.respond(new Request(forgedSwap))).status, 403);
    const tampered = `${ORVLET_LOCAL_PREVIEW_SCHEME}://${"0".repeat(64)}${urlA.pathname}`;
    assert.equal((await preview.respond(new Request(tampered))).status, 403);

    // Independent preview instance has a distinct ephemeral key
    const otherPreview = createBrowserLocalPreview();
    assert.equal((await otherPreview.respond(new Request(signedA))).status, 403);

    // Symlinked directory aliases (like macOS /var -> /private/var) preserve caller URL on decode,
    // share the canonical directory's HMAC origin, and reject post-authorization symlink retargeting.
    const canonicalHtmlA = await realpath(htmlA);
    const signedCanonicalA = await preview.resolveNavigation(pathToFileURL(canonicalHtmlA).href);
    assert.equal(new URL(signedCanonicalA).hostname, urlA.hostname);
    assert.equal(decodeBrowserLocalPreviewSourceUrl(signedCanonicalA), pathToFileURL(canonicalHtmlA).href);

    const aliasDir = join(root, "alias-a");
    await symlink(dirA, aliasDir);
    const aliasHtml = join(aliasDir, "index.html");
    const signedAlias = await preview.resolveNavigation(pathToFileURL(aliasHtml).href);
    assert.equal(new URL(signedAlias).hostname, urlA.hostname);
    assert.equal(decodeBrowserLocalPreviewSourceUrl(signedAlias), pathToFileURL(aliasHtml).href);
    assert.equal((await preview.respond(new Request(signedAlias))).status, 200);

    await rm(aliasDir);
    await symlink(dirB, aliasDir);
    assert.equal((await preview.respond(new Request(signedAlias))).status, 403, "retargeted directory symlink must be rejected");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("signed local preview blocks secrets/dotfiles, symlinks, hardlinks, FIFOs, oversized files, and enforces TTL + revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-preview-sec-"));
  const warnings: string[] = [];
  try {
    const dir = join(root, "app");
    const outsideDir = join(root, "outside");
    await mkdir(join(dir, ".git"), { recursive: true });
    await mkdir(join(dir, ".ssh"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const html = join(dir, "index.html");
    const outsideSecret = join(outsideDir, "secret.txt");
    await writeFile(html, "<h1>Safe</h1>", "utf8");
    await writeFile(outsideSecret, "TOP_SECRET_VALUE", "utf8");
    await writeFile(join(dir, ".env"), "API_KEY=123", "utf8");
    await writeFile(join(dir, ".env.production"), "API_KEY=456", "utf8");
    await writeFile(join(dir, ".git", "config"), "[core]", "utf8");
    await writeFile(join(dir, ".ssh", "id_rsa"), "PRIVATE", "utf8");
    await writeFile(join(dir, "server.pem"), "PEM", "utf8");
    await writeFile(join(dir, "tls.key"), "KEY", "utf8");
    await writeFile(join(dir, "secrets.json"), "{}", "utf8");
    await writeFile(join(dir, "big.bin"), Buffer.alloc(1024, 0x41));

    // Symlink escape + hardlink escape + FIFO
    const symlinkPath = join(dir, "escape-sym.txt");
    const hardlinkPath = join(dir, "escape-hard.txt");
    const fifoPath = join(dir, "pipe.txt");
    await symlink(outsideSecret, symlinkPath);
    await link(outsideSecret, hardlinkPath);
    await execFileAsync("mkfifo", [fifoPath]);

    let fakeNow = 10_000;
    const preview = createBrowserLocalPreview({
      warn: (msg) => warnings.push(msg),
      now: () => fakeNow,
      ttlMs: 5_000,
      maxResponseBytes: 512,
    });
    const signed = await preview.resolveNavigation(pathToFileURL(html).href);

    // Explicit secret & dotfile blocklist
    for (const blockedRel of [".env", ".env.production", ".git/config", ".ssh/id_rsa", "server.pem", "tls.key", "secrets.json"]) {
      const target = new URL(blockedRel, signed).href;
      assert.equal((await preview.respond(new Request(target))).status, 403, `must block ${blockedRel}`);
    }
    assert.equal(isBlockedPreviewPath(["nested", "private.key"]).blocked, true);

    // Symlink blocked (O_NOFOLLOW -> ELOOP -> 403)
    assert.equal((await preview.respond(new Request(new URL("escape-sym.txt", signed).href))).status, 403);
    // Hardlink blocked (nlink === 2 -> 403)
    assert.equal((await preview.respond(new Request(new URL("escape-hard.txt", signed).href))).status, 403);
    // FIFO blocked immediately without hanging (O_NONBLOCK + !isFile() -> 403)
    assert.equal((await preview.respond(new Request(new URL("pipe.txt", signed).href))).status, 403);
    // Directory request blocked
    assert.equal((await preview.respond(new Request(new URL(".", signed).href))).status, 403);
    // Oversized response returns 413
    assert.equal((await preview.respond(new Request(new URL("big.bin", signed).href))).status, 413);
    // Warnings must never leak file contents
    assert.ok(warnings.every((line) => !line.includes("TOP_SECRET_VALUE")));

    // Registering a hardlinked HTML entry file itself is rejected
    const hardlinkHtml = join(dir, "linked.html");
    await link(outsideSecret, hardlinkHtml);
    await assert.rejects(() => preview.resolveNavigation(pathToFileURL(hardlinkHtml).href));

    // TTL expiration immediately invalidates previously valid token
    fakeNow += 5_001;
    assert.equal((await preview.respond(new Request(signed))).status, 403);

    // Re-register then explicitly revokeDirectory
    const refreshed = await preview.resolveNavigation(pathToFileURL(html).href);
    assert.equal((await preview.respond(new Request(refreshed))).status, 200);
    assert.equal(await preview.revokeDirectory(dir), true);
    assert.equal((await preview.respond(new Request(refreshed))).status, 403);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("navigation policy rewrites/denies raw file:// when signed preview is active and preserves compatibility when inactive", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-nav-policy-"));
  try {
    const html = join(root, "page.html");
    await writeFile(html, "<h1>Nav</h1>", "utf8");
    const fileUrl = pathToFileURL(html).href;

    // Inactive registry: backward-compatible local HTML check
    setActiveBrowserLocalPreviewResolver(null);
    assert.equal(isSignedLocalPreviewActive(), false);
    assert.equal(isAllowedLocalHtmlFileUrl(fileUrl), true);
    assert.equal(isAllowedEmbeddedBrowserUrl(fileUrl), true);
    assert.equal(isAllowedEmbeddedBrowserUrl("file:///etc/passwd"), false);

    // Active registry via installBrowserLocalPreview
    const session = makeSession();
    const installed = installBrowserLocalPreview(session as never);
    try {
      assert.equal(isSignedLocalPreviewActive(), true);
      // Raw file:// (even HTML) is now denied directly
      assert.equal(isAllowedEmbeddedBrowserUrl(fileUrl), false);
      // Rewritten through Main resolver to signed orvlet-local-preview: URL
      const resolved = await resolveEmbeddedBrowserNavigationUrl(fileUrl);
      assert.equal(resolved.allowed, true);
      if (resolved.allowed) {
        assert.equal(resolved.rewritten, true);
        assert.equal(isSignedLocalPreviewUrl(resolved.url), true);
        assert.equal(isAllowedEmbeddedBrowserUrl(resolved.url), true);
        assert.equal(isAllowedEmbeddedBrowserNewWindowUrl(resolved.url), false);
      }
      // Non-HTML file:// remains denied
      const denied = await resolveEmbeddedBrowserNavigationUrl("file:///etc/passwd");
      assert.equal(denied.allowed, false);

      // Raw file handler installed on session returns network error
      const fileHandler = session.handlers.get("file");
      assert.ok(fileHandler);
      const errRes = await fileHandler!(new Request(fileUrl));
      assert.equal(errRes.type, "error");

      // IPC handler verifies host ownership and handles directory revocation
      const hostSender: FakeSender = { id: 10, mainFrame: { kind: "main" }, isDestroyed: () => false };
      const otherSender: FakeSender = { id: 20, mainFrame: { kind: "main" }, isDestroyed: () => false };
      windowsBySender.set(hostSender, { id: 1, webContents: hostSender, isDestroyed: () => false });
      windowsBySender.set(otherSender, { id: 2, webContents: otherSender, isDestroyed: () => false });
      const guest = makeFakeGuest({ id: 101, host: hostSender, session });
      guestsById.set(101, guest);

      const loadHandler = ipcHandlers.get(BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL);
      assert.ok(loadHandler);
      await assert.rejects(
        () => loadHandler!({ sender: otherSender, senderFrame: otherSender.mainFrame }, { webContentsId: 101, url: fileUrl }),
        /owner mismatch/u,
      );
      await loadHandler!({ sender: hostSender, senderFrame: hostSender.mainFrame }, { webContentsId: 101, url: fileUrl });
      assert.equal(guest.loadedUrls.length, 1);
      assert.equal(isSignedLocalPreviewUrl(guest.loadedUrls[0]!), true);

      const revokeHandler = ipcHandlers.get(BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL);
      assert.ok(revokeHandler);
      const revRes = (await revokeHandler!(
        { sender: hostSender, senderFrame: hostSender.mainFrame },
        { rootDir: root },
      )) as { revoked: boolean };
      assert.equal(revRes.revoked, true);
    } finally {
      installed.dispose();
      windowsBySender.clear();
      guestsById.clear();
    }
    assert.equal(isSignedLocalPreviewActive(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveGuestCaptureCropRect scales empirically across fractional DPR, virtual surfaces, and clamps bounds", () => {
  // 1.5x fractional DPR: outward rounding avoids losing 1px edge
  assert.deepEqual(
    resolveGuestCaptureCropRect(
      { x: 10.2, y: 20.4, width: 100.2, height: 50.2, viewportWidth: 800, viewportHeight: 600 },
      { width: 1200, height: 900 },
    ),
    { x: 15, y: 30, width: 151, height: 76 },
  );
  // Virtual DPR=1 viewport rendered onto 2x Retina surface
  assert.deepEqual(
    resolveGuestCaptureCropRect(
      { x: 50, y: 25, width: 120, height: 40, viewportWidth: 400, viewportHeight: 300 },
      { width: 800, height: 600 },
    ),
    { x: 100, y: 50, width: 240, height: 80 },
  );
  // Partially offscreen gets clamped cleanly
  assert.deepEqual(
    resolveGuestCaptureCropRect(
      { x: -10, y: 280, width: 50, height: 40, viewportWidth: 400, viewportHeight: 300 },
      { width: 400, height: 300 },
    ),
    { x: 0, y: 280, width: 40, height: 20 },
  );
  // Fully offscreen or invalid returns null
  assert.equal(
    resolveGuestCaptureCropRect(
      { x: 500, y: 0, width: 50, height: 50, viewportWidth: 400, viewportHeight: 300 },
      { width: 800, height: 600 },
    ),
    null,
  );
  assert.equal(
    resolveGuestCaptureCropRect(
      { x: Number.NaN, y: 0, width: 10, height: 10, viewportWidth: 400, viewportHeight: 300 },
      { width: 800, height: 600 },
    ),
    null,
  );
});

test("Main guest capture enforces hostWebContents ownership, supports PNG crop & PDF export, and releases hung captures safely", async () => {
  const warnings: string[] = [];
  const hostA: FakeSender = { id: 1, mainFrame: { f: 1 }, isDestroyed: () => false };
  const hostB: FakeSender = { id: 2, mainFrame: { f: 2 }, isDestroyed: () => false };
  const map = new Map<number, FakeGuest>();

  const img = makeNativeImage(1600, 1200);
  const guestOwnedByA = makeFakeGuest({
    id: 500,
    host: hostA,
    capturePage: async () => img,
    printToPDF: async () => PDF_BYTES,
  });
  map.set(500, guestOwnedByA);

  const controller = createBrowserGuestPageCaptureHandler({
    logger: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
    getGuestById: (id) => map.get(id),
    deadlineMs: 30,
    lateReleaseMs: 80,
  });

  // Renderer B cannot capture Renderer A's guest
  const deniedCrossOwner = await controller.handleCapture(
    { sender: hostB, senderFrame: hostB.mainFrame },
    { webContentsId: 500 },
  );
  assert.deepEqual(deniedCrossOwner, { success: false, error: "guest_not_owned" });

  // Subframe of Renderer A cannot capture
  const deniedSubframe = await controller.handleCapture(
    { sender: hostA, senderFrame: { f: "sub" } },
    { webContentsId: 500 },
  );
  assert.deepEqual(deniedSubframe, { success: false, error: "guest_not_owned" });

  // Cropped PNG capture scales empirically (1600/800 = 2x)
  const cropped = await controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    {
      webContentsId: 500,
      clip: { x: 10, y: 20, width: 100, height: 50, viewportWidth: 800, viewportHeight: 600 },
    },
  );
  assert.equal(cropped.success, true);
  assert.equal(cropped.mimeType, "image/png");
  assert.equal(cropped.width, 200);
  assert.equal(cropped.height, 100);
  assert.deepEqual(img.crops, [{ x: 20, y: 40, width: 200, height: 100 }]);
  assert.ok(cropped.data instanceof ArrayBuffer && cropped.data.byteLength > 0);

  // PDF export via Main handler
  const pdf = await controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    { webContentsId: 500, format: "pdf" },
  );
  assert.equal(pdf.success, true);
  assert.equal(pdf.mimeType, "application/pdf");
  assert.equal(new TextDecoder().decode(new Uint8Array(pdf.data!)), "%PDF-1.7\n%mock-pdf\n");

  // Hung capture triggers bounded timeout, blocks concurrent calls while late, then releases at lateReleaseMs
  let releaseHung!: () => void;
  let calls = 0;
  const hungGuest = makeFakeGuest({
    id: 501,
    host: hostA,
    capturePage: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseHung = () => resolve(makeNativeImage(400, 300));
        });
      }
      return Promise.resolve(makeNativeImage(400, 300));
    },
  });
  map.set(501, hungGuest);

  const firstPromise = controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    { webContentsId: 501 },
  );
  // Concurrent request immediately rejected
  const concurrent = await controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    { webContentsId: 501 },
  );
  assert.deepEqual(concurrent, { success: false, error: "capture_in_progress" });

  // First request hits deadline timeout
  const timedOut = await firstPromise;
  assert.deepEqual(timedOut, { success: false, error: "capture_timeout" });
  assert.equal(controller.isInFlight(501), true);

  // Still blocked while waiting for late release
  const stillLate = await controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    { webContentsId: 501 },
  );
  assert.deepEqual(stillLate, { success: false, error: "capture_in_progress" });

  // After lateReleaseMs elapses, lock forcibly releases so a fresh capture succeeds
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(controller.isInFlight(501), false);
  const recovered = await controller.handleCapture(
    { sender: hostA, senderFrame: hostA.mainFrame },
    { webContentsId: 501 },
  );
  assert.equal(recovered.success, true);
  releaseHung();

  // IPC registration binds CAPTURE_BROWSER_GUEST_PAGE_CHANNEL cleanly
  registerDesktopCaptureBrowserGuestPageIpcHandler({ warn: () => undefined }, { getGuestById: (id) => map.get(id) });
  assert.ok(ipcHandlers.has(CAPTURE_BROWSER_GUEST_PAGE_CHANNEL));
  assert.ok(warnings.some((w) => w.includes("forcing lock release")));
});
