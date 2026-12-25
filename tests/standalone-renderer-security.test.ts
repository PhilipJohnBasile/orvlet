import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
  createDesktopAppUrlMatcher,
  decideDesktopPermission,
  installDesktopSessionPermissionPolicy,
  listAllowedDesktopPermissions,
  resolveAppSubframeNavigation,
  resolveAppWindowNavigation,
  resolveAppWindowOpen,
  type DesktopPermissionSurface,
} from "../packages/desktop/src/main/desktopRendererSecurityPolicy.js";
import {
  buildDevelopmentRendererContentSecurityPolicyDirectives,
  buildRendererContentSecurityPolicyDirectives,
  parseContentSecurityPolicy,
  readContentSecurityPolicyFromHtml,
  serializeContentSecurityPolicy,
} from "../packages/desktop/scripts/renderer-content-security-policy.mjs";

const RENDERER_DIRECTORY_URL = "file:///Applications/Orvlet.app/Contents/Resources/app.asar/out/renderer/";
const APP_PAGE_URL = `${RENDERER_DIRECTORY_URL}index.html?locale=en-US`;
const isAppUrl = createDesktopAppUrlMatcher({ rendererDirectoryUrl: RENDERER_DIRECTORY_URL });

const PERMISSION_TABLE: Array<[permission: string, app: boolean, embeddedBrowser: boolean]> = [
  ["clipboard-read", true, false],
  ["clipboard-sanitized-write", true, true],
  ["fullscreen", true, true],
  ["media", false, false],
  ["display-capture", false, false],
  ["geolocation", false, false],
  ["notifications", false, false],
  ["midi", false, false],
  ["midiSysex", false, false],
  ["hid", false, false],
  ["serial", false, false],
  ["usb", false, false],
  ["idle-detection", false, false],
  ["pointerLock", false, false],
  ["keyboardLock", false, false],
  ["window-management", false, false],
  ["storage-access", false, false],
  ["top-level-storage-access", false, false],
  ["mediaKeySystem", false, false],
  ["speaker-selection", false, false],
  ["fileSystem", false, false],
  ["openExternal", false, false],
  ["deprecated-sync-clipboard-read", false, false],
  ["unknown", false, false],
];

test("permission policy table: app interface and embedded browser", () => {
  for (const [permission, app, embeddedBrowser] of PERMISSION_TABLE) {
    const decide = (surface: DesktopPermissionSurface, requestingUrl: string) =>
      decideDesktopPermission({ surface, permission, requestingUrl, isAppUrl });
    assert.equal(decide("app", APP_PAGE_URL), app, `app ${permission}`);
    assert.equal(decide("embedded-browser", "https://example.com/"), embeddedBrowser, `site ${permission}`);
  }
  assert.deepEqual(listAllowedDesktopPermissions("app"), [
    "clipboard-read",
    "clipboard-sanitized-write",
    "fullscreen",
  ]);
  assert.deepEqual(listAllowedDesktopPermissions("embedded-browser"), [
    "clipboard-sanitized-write",
    "fullscreen",
  ]);
});

test("app permissions are granted only to the Orvlet interface itself", () => {
  for (const requestingUrl of [
    "data:text/html,hello",
    "https://example.com/",
    "http://localhost:5174/",
    "file:///Users/someone/Downloads/page.html",
    "",
  ]) {
    assert.equal(
      decideDesktopPermission({ surface: "app", permission: "clipboard-read", requestingUrl, isAppUrl }),
      false,
      requestingUrl,
    );
  }
  // Permission checks report the file:// origin rather than the page URL.
  assert.equal(
    decideDesktopPermission({
      surface: "app",
      permission: "clipboard-sanitized-write",
      requestingUrl: "file:///",
      isAppUrl,
    }),
    true,
  );
});

test("the development server counts as the interface only when configured", () => {
  const devMatcher = createDesktopAppUrlMatcher({
    rendererDirectoryUrl: RENDERER_DIRECTORY_URL,
    developmentServerUrl: "http://localhost:5174",
  });
  assert.equal(devMatcher("http://localhost:5174/?x=1"), true);
  assert.equal(devMatcher("http://localhost:5175/"), false);
  assert.equal(isAppUrl("http://localhost:5174/"), false);
});

test("installing the policy wires default-deny request, check and device handlers", () => {
  const handlers: {
    request?: (...args: never[]) => void;
    check?: (...args: never[]) => boolean;
    device?: (...args: never[]) => boolean;
  } = {};
  const fakeSession = {
    setPermissionRequestHandler: (handler: never) => {
      handlers.request = handler;
    },
    setPermissionCheckHandler: (handler: never) => {
      handlers.check = handler;
    },
    setDevicePermissionHandler: (handler: never) => {
      handlers.device = handler;
    },
  };
  const warnings: unknown[] = [];
  installDesktopSessionPermissionPolicy(fakeSession as never, {
    surface: "embedded-browser",
    isAppUrl,
    logger: { warn: (...args) => warnings.push(args) },
  });
  const decisions: boolean[] = [];
  const request = handlers.request as unknown as (
    webContents: null,
    permission: string,
    callback: (allowed: boolean) => void,
    details: { requestingUrl: string },
  ) => void;
  request(null, "media", (allowed) => decisions.push(allowed), { requestingUrl: "https://example.com/" });
  request(null, "fullscreen", (allowed) => decisions.push(allowed), { requestingUrl: "https://example.com/" });
  assert.deepEqual(decisions, [false, true]);
  assert.equal(warnings.length, 1);
  const check = handlers.check as unknown as (webContents: null, permission: string, origin: string, details: { isMainFrame?: boolean; mediaType?: string }) => boolean;
  assert.equal(check(null, "geolocation", "https://example.com", {}), false);
  assert.equal(check(null, "clipboard-sanitized-write", "https://example.com", {}), true);
  assert.equal((handlers.device as unknown as () => boolean)(), false);
});

test("the app window stays on its own page; links go to the default browser", () => {
  assert.equal(resolveAppWindowNavigation(APP_PAGE_URL, `${RENDERER_DIRECTORY_URL}index.html#x`), "allow");
  assert.equal(resolveAppWindowNavigation("http://localhost:5174/", "http://localhost:5174/?a=1"), "allow");
  assert.equal(resolveAppWindowNavigation(APP_PAGE_URL, "https://example.com/"), "open-external");
  assert.equal(resolveAppWindowNavigation(APP_PAGE_URL, "mailto:someone@example.com"), "open-external");
  for (const url of [
    "file:///etc/passwd",
    `${RENDERER_DIRECTORY_URL}resource-manager.html`,
    "javascript:alert(1)",
    "data:text/html,hello",
    "orvlet-media://local/preview?path=/x",
    "chrome://settings",
    "not a url",
  ]) {
    assert.equal(resolveAppWindowNavigation(APP_PAGE_URL, url), "deny", url);
  }
  assert.equal(resolveAppWindowOpen("https://example.com/"), "open-external");
  assert.equal(resolveAppWindowOpen("http://127.0.0.1:8080/"), "open-external");
  assert.equal(resolveAppWindowOpen("mailto:someone@example.com"), "open-external");
  for (const url of [
    "about:blank",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,x",
    "https://user:secret@example.com/",
    "maps://?ll=37.3349,-122.009&q=Apple%20Park",
    "",
  ]) {
    assert.equal(resolveAppWindowOpen(url), "deny", url);
  }
});

test("app subframes allow local PDF and game-preview frames and open external PDF links in the default browser", () => {
  for (const allowedUrl of [
    "about:blank",
    "blob:file:///00000000-0000-0000-0000-000000000001",
    "blob:null/00000000-0000-0000-0000-000000000001",
    "blob:http://localhost:5174/00000000-0000-0000-0000-000000000001",
    "blob:http://127.0.0.1:5174/00000000-0000-0000-0000-000000000001",
    "orvlet-media://local/preview?path=%2Ftmp%2Fdoc.pdf",
    "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
    "http://127.0.0.1:4321/index.html",
  ]) {
    assert.equal(resolveAppSubframeNavigation(allowedUrl), "allow", allowedUrl);
  }

  // Clicking an external link (http, https, mailto) inside a local PDF subframe opens externally.
  const pdfFrame = "blob:file:///00000000-0000-0000-0000-000000000001";
  assert.equal(resolveAppSubframeNavigation("https://example.com/docs", { currentFrameUrl: pdfFrame }), "open-external");
  assert.equal(resolveAppSubframeNavigation("http://example.com/docs", { currentFrameUrl: pdfFrame }), "open-external");
  assert.equal(resolveAppSubframeNavigation("mailto:someone@example.com", { currentFrameUrl: pdfFrame }), "open-external");
  assert.equal(
    resolveAppSubframeNavigation("http://127.0.0.1:8080/local-link", {
      currentFrameUrl: pdfFrame,
      isMainFrameInitiator: false,
    }),
    "open-external",
  );
  // Main-frame switching a subframe to the loopback game preview remains allowed.
  assert.equal(
    resolveAppSubframeNavigation("http://127.0.0.1:8080/game", {
      currentFrameUrl: pdfFrame,
      isMainFrameInitiator: true,
    }),
    "allow",
  );

  for (const deniedUrl of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hello",
    "blob:https://evil.example/00000000-0000-0000-0000-000000000001",
    "blob:http://evil.example/00000000-0000-0000-0000-000000000001",
    "chrome://settings",
    "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.html",
    "https://user:secret@example.com/",
    "orvlet://settings",
    "ftp://example.com/file.pdf",
    "not a url",
  ]) {
    assert.equal(resolveAppSubframeNavigation(deniedUrl, { currentFrameUrl: pdfFrame }), "deny", deniedUrl);
  }
});

function assertStrictRendererPolicy(directives: Record<string, string[]>) {
  assert.deepEqual(directives["default-src"], ["'self'"]);
  assert.deepEqual(directives["script-src"], ["'self'", "'wasm-unsafe-eval'"]);
  // Built-in Chromium PDF viewer plugin requires local blob:/orvlet-media:/self object loading only.
  assert.deepEqual(directives["object-src"], ["'self'", "blob:", "orvlet-media:"]);
  // Game engine mode loopback preview + local PDF blob:/orvlet-media: frames only.
  assert.deepEqual(directives["frame-src"], ["http://127.0.0.1:*", "blob:", "orvlet-media:"]);
  for (const name of ["frame-src", "object-src"]) {
    const sources = directives[name] ?? [];
    for (const forbidden of ["https:", "http:", "*", "data:", "'unsafe-eval'", "'unsafe-inline'", "ws:", "wss:"]) {
      assert.equal(sources.includes(forbidden), false, `${name} must not allow ${forbidden}`);
    }
    assert.equal(
      sources.some((source) => /^[a-z]+:\/\//u.test(source) && source !== "http://127.0.0.1:*"),
      false,
      `${name} must not allow remote origins`,
    );
  }
  assert.deepEqual(directives["base-uri"], ["'none'"]);
  assert.deepEqual(directives["form-action"], ["'none'"]);
  assert.deepEqual(directives["worker-src"], ["'self'"]);
  for (const name of ["script-src", "style-src", "font-src", "connect-src", "worker-src", "default-src"]) {
    const sources = directives[name] ?? [];
    for (const forbidden of ["'unsafe-eval'", "*", "https:", "http:", "ws:", "wss:"]) {
      assert.equal(sources.includes(forbidden), false, `${name} must not allow ${forbidden}`);
    }
    assert.equal(sources.some((source) => /^[a-z]+:\/\//u.test(source)), false, `${name} has a remote origin`);
  }
  assert.equal(directives["script-src"]?.includes("'unsafe-inline'"), false);
  assert.equal(directives["script-src"]?.includes("data:"), false);
  assert.ok(directives["media-src"]?.includes("orvlet-media:"));
  assert.ok(directives["img-src"]?.includes("orvlet-media:"));
}

test("the production renderer policy has the required directives", () => {
  const policy = serializeContentSecurityPolicy(buildRendererContentSecurityPolicyDirectives());
  assertStrictRendererPolicy(parseContentSecurityPolicy(policy));
});

test("the development relaxation only adds inline scripts and the dev server origin", () => {
  const directives = buildDevelopmentRendererContentSecurityPolicyDirectives("http://localhost:5174");
  assert.deepEqual(directives["script-src"], ["'self'", "'wasm-unsafe-eval'", "'unsafe-inline'", "http://localhost:5174"]);
  assert.ok(directives["connect-src"]?.includes("ws://localhost:5174"));
  assert.equal(directives["script-src"]?.includes("'unsafe-eval'"), false);
});

const BUILT_RENDERER_DIRECTORY = resolve(import.meta.dirname, "../packages/desktop/out/renderer");
for (const page of ["index.html", "resource-manager.html"]) {
  const builtPage = resolve(BUILT_RENDERER_DIRECTORY, page);
  test(
    `the built ${page} carries the renderer policy before any script`,
    { skip: existsSync(builtPage) ? false : "desktop renderer not built" },
    () => {
      const html = readFileSync(builtPage, "utf8");
      const policy = readContentSecurityPolicyFromHtml(html);
      assert.ok(policy, "missing Content-Security-Policy meta tag");
      assertStrictRendererPolicy(parseContentSecurityPolicy(policy));
      assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<script"), "policy must precede scripts");
      // No inline script survives the build; the startup shell script is bundled.
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/iu.test(html), false, "inline script in built HTML");
    },
  );
}
