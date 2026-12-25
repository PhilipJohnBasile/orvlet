import assert from "node:assert/strict";
import test from "node:test";
import {
  deliverEnvironmentBrowserRequest,
  isPreviewableUrl,
  useEnvironmentBrowserBridgeStore,
} from "@/environments/environmentBrowserBridge.js";
import {
  ENVIRONMENT_HEADER_COLLAPSE,
  errorText,
  isLocalEnvironmentWorkspace,
  isPanelAnchorVisible,
  resolveEnvironmentShortcutSlot,
} from "@/environments/environmentUiModel.js";

const key = (code: string, modifiers: Partial<Record<"ctrlKey" | "altKey" | "metaKey" | "shiftKey", boolean>>) => ({
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  shiftKey: false,
  code,
  ...modifiers,
});

test("environment action shortcuts use Ctrl+Alt+1..9 only", () => {
  assert.equal(resolveEnvironmentShortcutSlot(key("Digit3", { ctrlKey: true, altKey: true })), 3);
  assert.equal(resolveEnvironmentShortcutSlot(key("Digit0", { ctrlKey: true, altKey: true })), null);
  assert.equal(resolveEnvironmentShortcutSlot(key("Digit3", { ctrlKey: true })), null);
  assert.equal(
    resolveEnvironmentShortcutSlot(key("Digit3", { ctrlKey: true, altKey: true, metaKey: true })),
    null,
  );
  assert.equal(
    resolveEnvironmentShortcutSlot(key("Digit3", { ctrlKey: true, altKey: true, shiftKey: true })),
    null,
  );
  assert.equal(resolveEnvironmentShortcutSlot(key("KeyA", { ctrlKey: true, altKey: true })), null);
});

test("environment controls are local-project only", () => {
  assert.equal(isLocalEnvironmentWorkspace("/work/app", undefined), true);
  assert.equal(isLocalEnvironmentWorkspace("/work/app", "/work/app"), true);
  assert.equal(isLocalEnvironmentWorkspace("/work/app", "remote:ssh:host:22:me:/work/app"), false);
  assert.equal(isLocalEnvironmentWorkspace("/work/app", "remote:unknown"), false);
  assert.equal(isLocalEnvironmentWorkspace(null, undefined), false);
});

test("errors keep the Host's sentence", () => {
  assert.equal(
    errorText(new Error("Error invoking remote method 'x': Error: Enable this project's environment first.")),
    "Enable this project's environment first.",
  );
});

test("browser bridge: only the matching workspace consumes a preview request", () => {
  assert.equal(isPreviewableUrl("http://localhost:5173/"), true);
  assert.equal(isPreviewableUrl("file:///etc/passwd"), false);
  assert.equal(isPreviewableUrl("javascript:alert(1)"), false);
  const store = useEnvironmentBrowserBridgeStore;
  store.getState().requestOpen("/work/app", "http://localhost:5173/");
  const pending = store.getState().pendingRequest;
  assert.equal(pending?.workspaceKey, "/work/app");
  store.getState().consumeRequest("other-request");
  assert.ok(store.getState().pendingRequest, "a different request id does not clear it");
  store.getState().consumeRequest(pending!.requestId);
  assert.equal(store.getState().pendingRequest, null);
});

test("browser bridge: the opener returns the new tab id and the workspace records it", () => {
  const store = useEnvironmentBrowserBridgeStore;
  const opened: string[] = [];
  const requestId = store.getState().requestOpen("/work/app", "http://localhost:5173/");
  const request = store.getState().pendingRequest;
  assert.equal(request?.requestId, requestId);

  // Another workspace's opener neither consumes the request nor opens anything.
  assert.equal(
    deliverEnvironmentBrowserRequest("/work/other", request, (url) => {
      opened.push(url);
      return "browser:wrong";
    }),
    null,
  );
  assert.ok(store.getState().pendingRequest);

  const tabId = deliverEnvironmentBrowserRequest("/work/app", request, (url) => {
    opened.push(url);
    return "browser:tab-1";
  });
  assert.equal(tabId, "browser:tab-1");
  assert.deepEqual(opened, ["http://localhost:5173/"]);
  assert.equal(store.getState().pendingRequest, null);
  assert.deepEqual(store.getState().lastOpenedByWorkspace["/work/app"], {
    requestId,
    workspaceKey: "/work/app",
    url: "http://localhost:5173/",
    tabId: "browser:tab-1",
    colorScheme: null,
  });
  assert.equal(store.getState().lastOpenedByWorkspace["/work/other"], undefined);

  // The color-scheme projection follows only the recorded tab.
  store.getState().setPreviewColorScheme("/work/app", "browser:stale", "dark");
  assert.equal(store.getState().lastOpenedByWorkspace["/work/app"]?.colorScheme, null);
  store.getState().setPreviewColorScheme("/work/app", "browser:tab-1", "dark");
  assert.equal(store.getState().lastOpenedByWorkspace["/work/app"]?.colorScheme, "dark");

  // An opener that creates no tab (web, or a reused share tab) clears the record.
  store.getState().requestOpen("/work/app", "http://localhost:5173/next");
  assert.equal(
    deliverEnvironmentBrowserRequest("/work/app", store.getState().pendingRequest, () => undefined),
    null,
  );
  assert.equal(store.getState().lastOpenedByWorkspace["/work/app"], undefined);

  // Non-previewable URLs are consumed but never opened.
  store.getState().requestOpen("/work/app", "file:///etc/passwd");
  assert.equal(
    deliverEnvironmentBrowserRequest("/work/app", store.getState().pendingRequest, () => "browser:x"),
    null,
  );
  assert.equal(store.getState().pendingRequest, null);
  assert.deepEqual(opened, ["http://localhost:5173/"]);
});

test("header collapse keeps the environment panel trigger visible", () => {
  assert.match(ENVIRONMENT_HEADER_COLLAPSE.inlineControls, /workspace-header:hidden/);
  assert.doesNotMatch(ENVIRONMENT_HEADER_COLLAPSE.panelTrigger, /hidden/);
});

test("an open panel requires a visible, connected anchor", () => {
  const anchor = (width: number, height: number, isConnected = true) => ({
    isConnected,
    getBoundingClientRect: () => ({ width, height }),
  });
  assert.equal(isPanelAnchorVisible(anchor(32, 32)), true);
  assert.equal(isPanelAnchorVisible(anchor(0, 0)), false, "display: none");
  assert.equal(isPanelAnchorVisible(anchor(32, 0)), false);
  assert.equal(isPanelAnchorVisible(anchor(32, 32, false)), false, "unmounted");
  assert.equal(isPanelAnchorVisible(null), false);
});
