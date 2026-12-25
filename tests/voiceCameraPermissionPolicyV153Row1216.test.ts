import assert from "node:assert/strict";
import test from "node:test";
import {
  decideDesktopPermission,
  installDesktopSessionPermissionPolicy,
  type DesktopPermissionDecisionInput,
} from "../packages/desktop/src/main/desktopRendererSecurityPolicy.js";
import {
  grantVoiceCameraLease,
  revokeVoiceCameraLease,
} from "../packages/desktop/src/main/voice/voiceCameraPermissionsV153Row1216.js";
import type { Session, WebContents } from "electron";

const appUrl =
  "file:///Applications/Orvlet.app/Contents/Resources/app.asar/out/renderer/index.html";

function cameraPermission(overrides: Partial<DesktopPermissionDecisionInput> = {}): boolean {
  return decideDesktopPermission({
    surface: "app",
    permission: "media",
    requestingUrl: appUrl,
    isAppUrl: (url) => url === appUrl,
    voiceCameraLease: true,
    mediaTypes: ["video"],
    isMainFrame: true,
    ...overrides,
  });
}

test("an active Main lease permits video-only camera access to the app main frame", () => {
  assert.equal(cameraPermission(), true);
});

test("camera access stays denied without a lease or app-origin check", () => {
  assert.equal(cameraPermission({ voiceCameraLease: false }), false);
  assert.equal(cameraPermission({ requestingUrl: "https://example.com" }), false);
  assert.equal(cameraPermission({ isMainFrame: false }), false);
});

test("the app never gets microphone or combined audio and camera access", () => {
  assert.equal(cameraPermission({ mediaTypes: ["audio"] }), false);
  assert.equal(cameraPermission({ mediaTypes: ["audio", "video"] }), false);
  assert.equal(cameraPermission({ mediaTypes: undefined, mediaType: "audio" }), false);
  assert.equal(cameraPermission({ mediaTypes: undefined, mediaType: "unknown" }), false);
});

test("an embedded browser lease cannot grant media access and unrelated app permissions remain unchanged", () => {
  assert.equal(cameraPermission({ surface: "embedded-browser" }), false);
  assert.equal(
    decideDesktopPermission({
      surface: "app",
      permission: "clipboard-sanitized-write",
      requestingUrl: appUrl,
      isAppUrl: (url) => url === appUrl,
    }),
    true,
  );
});

test("installed permission handlers consult the Main lease for request and check callbacks", () => {
  type RequestHandler = NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
  type CheckHandler = NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;
  let requestHandler: RequestHandler | null = null;
  let checkHandler: CheckHandler | null = null;
  const target = {
    setPermissionRequestHandler(handler: RequestHandler | null) {
      requestHandler = handler;
    },
    setPermissionCheckHandler(handler: CheckHandler | null) {
      checkHandler = handler;
    },
    setDevicePermissionHandler() {},
  } as unknown as Session;
  installDesktopSessionPermissionPolicy(target, {
    surface: "app",
    isAppUrl: (url) => url === appUrl,
    logger: { warn: () => undefined },
  });
  const owner = {
    id: 421,
    isDestroyed: () => false,
    getURL: () => appUrl,
  } as unknown as WebContents;
  grantVoiceCameraLease(owner.id, "active-voice-session");
  let requested: boolean | null = null;
  requestHandler!(owner, "media", (allowed) => (requested = allowed), {
    requestingUrl: appUrl,
    isMainFrame: true,
    mediaTypes: ["video"],
  });
  assert.equal(requested, true);
  assert.equal(
    checkHandler!(owner, "media", appUrl, {
      mediaType: "video",
      isMainFrame: true,
    }),
    true,
  );
  assert.equal(
    checkHandler!(null, "media", appUrl, { mediaType: "video", isMainFrame: true }),
    false,
  );
  revokeVoiceCameraLease(owner.id, "active-voice-session");
});
