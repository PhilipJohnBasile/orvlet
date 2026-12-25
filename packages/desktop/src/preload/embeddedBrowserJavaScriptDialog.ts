import { contextBridge, ipcRenderer } from "electron";
import { PlatformChannels } from "@orvlet/shared/channels";
import { installEmbeddedBrowserWheelForwarding } from "./embeddedBrowserWheel.js";
import { createPageAnnotationBridge } from "./pageAnnotationApi.js";
import { PAGE_ANNOTATION_CONTROL_CHANNEL } from "@orvlet/shared/page-annotation-api";
import { PAGE_WORLD_ELEMENT_CONTEXT_KEY } from "./pageWorldContext.js";

const BRIDGE_KEY = "__orvletEmbeddedBrowserJavaScriptDialog__";

if (typeof window !== "undefined") {
  installEmbeddedBrowserWheelForwarding(window, (channel, payload) => {
    ipcRenderer.sendToHost(channel, payload);
  });
}

// Page-side annotation API (row 1815): the page registers targets, metadata, presets and controls;
// Orvlet shows them when the user annotates the page. Only the top frame may register.
if (typeof window !== "undefined" && window.top === window) {
  const annotations = createPageAnnotationBridge({ sendToHost: (channel, payload) => ipcRenderer.sendToHost(channel, payload) });
  contextBridge.exposeInMainWorld("orvletAnnotations", annotations.api);
  ipcRenderer.on(PAGE_ANNOTATION_CONTROL_CHANNEL, (_event, payload: unknown) => annotations.handleControl(payload));
}

interface DialogBridgeResult {
  handled: boolean;
  value?: boolean;
}

contextBridge.exposeInMainWorld(BRIDGE_KEY, {
  show(type: "alert" | "confirm", message: string): DialogBridgeResult {
    try {
      const result = ipcRenderer.sendSync(PlatformChannels.EmbeddedBrowserJavaScriptDialog, {
        type,
        message,
      }) as unknown;
      if (typeof result !== "object" || result === null) return { handled: false };
      const candidate = result as Partial<DialogBridgeResult>;
      if (candidate.handled !== true) return { handled: false };
      return {
        handled: true,
        ...(typeof candidate.value === "boolean" ? { value: candidate.value } : {}),
      };
    } catch {
      // Mainly return when Chromium's native API is unavailable; the web page dialog cannot be caught.
      return { handled: false };
    }
  },
});

contextBridge.executeInMainWorld({
  func: (bridgeKey: string) => {
    type Bridge = {
      show: (type: "alert" | "confirm", message: string) => DialogBridgeResult;
    };
    const bridge = (window as unknown as Record<string, Bridge | undefined>)[bridgeKey];
    if (!bridge) return;

    const installedConfirmByWindow = new WeakMap<Window, Window["confirm"]>();
    const observedFrames = new WeakSet<HTMLIFrameElement>();

    const installInWindow = (target: Window): void => {
      try {
        if (installedConfirmByWindow.get(target) === target.confirm) return;
        const nativeAlert = target.alert.bind(target);
        const nativeConfirm = target.confirm.bind(target);
        target.alert = (message?: unknown): void => {
          const text = message === undefined ? "" : String(message);
          const result = bridge.show("alert", text);
          if (!result.handled) nativeAlert(text);
        };
        const wrappedConfirm = (message?: string): boolean => {
          const text = message === undefined ? "" : String(message);
          const result = bridge.show("confirm", text);
          return result.handled ? result.value === true : nativeConfirm(text);
        };
        target.confirm = wrappedConfirm;
        installedConfirmByWindow.set(target, wrappedConfirm);
      } catch {
        // Cross-origin frames do not allow the host to read Window; the same preload loads itself during real navigation.
      }
    };

    const installFrameTree = (target: Window): void => {
      installInWindow(target);
      try {
        for (const frame of target.document.querySelectorAll("iframe")) {
          if (!observedFrames.has(frame)) {
            observedFrames.add(frame);
            frame.addEventListener(
              "load",
              () => {
                if (frame.contentWindow) installFrameTree(frame.contentWindow);
              },
              true,
            );
          }
          if (frame.contentWindow) installFrameTree(frame.contentWindow);
        }
      } catch {
        // Handle the cross-origin document frame tree by matching each frame's own preload.
      }
    };

    installFrameTree(window);
    const observeFrames = (): void => {
      installFrameTree(window);
      const root = window.document?.documentElement;
      if (!root) return;
      // Electron does not perform document navigation for about:blank iframes with no src.
      // To do this, run a separate preload; once the page is inserted, install the same package from the same-origin parent frame.
      new window.MutationObserver(() => installFrameTree(window)).observe(root, {
        childList: true,
        subtree: true,
      });
    };
    if (window.document?.documentElement) observeFrames();
    else window.addEventListener?.("DOMContentLoaded", observeFrames, { once: true });
  },
  args: [BRIDGE_KEY],
});

// Bounded PageWorld component context bridge (specs/browser-use.md, row 3292): inspects React
// fiber / component metadata inside the page's main world and returns only sanitized primitives.
if (typeof window !== "undefined" && window.top === window) {
  contextBridge.executeInMainWorld({
    func: (contextKey: string) => {
      const trim = (value: unknown): string | undefined => {
        if (typeof value !== "string") return undefined;
        const normalized = value.replace(/[\r\n\t]+/gu, " ").trim();
        if (!normalized) return undefined;
        return normalized.length > 240 ? normalized.slice(0, 240) : normalized;
      };
      const posInt = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

      const reader = (element: unknown) => {
        if (!element || typeof element !== "object") return null;
        try {
          const keys = Object.keys(element as Record<string, unknown>);
          const fiberKey = keys.find(
            (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"),
          );
          if (!fiberKey) return null;
          let fiber = (element as Record<string, unknown>)[fiberKey] as
            | {
                type?: unknown;
                _debugSource?: { fileName?: unknown; lineNumber?: unknown; columnNumber?: unknown };
                return?: unknown;
              }
            | null
            | undefined;
          for (let depth = 0; fiber && typeof fiber === "object" && depth < 24; depth += 1) {
            const fiberType = fiber.type as
              | {
                  displayName?: unknown;
                  name?: unknown;
                  render?: { displayName?: unknown; name?: unknown };
                }
              | string
              | null
              | undefined;
            const name =
              typeof fiberType === "function" || (fiberType && typeof fiberType === "object")
                ? trim(fiberType.displayName) ??
                  trim(fiberType.name) ??
                  trim(fiberType.render?.displayName) ??
                  trim(fiberType.render?.name)
                : undefined;
            const path = trim(fiber._debugSource?.fileName);
            const line = posInt(fiber._debugSource?.lineNumber);
            const column = posInt(fiber._debugSource?.columnNumber);
            if (name) {
              return {
                version: 1,
                name,
                props: {},
                redactedProps: [],
                source:
                  path && line !== undefined
                    ? { path, line, ...(column !== undefined ? { column } : {}) }
                    : undefined,
              };
            }
            fiber = fiber.return as typeof fiber;
          }
          return null;
        } catch {
          return null;
        }
      };

      try {
        Object.defineProperty(window, contextKey, {
          value: reader,
          configurable: false,
          enumerable: false,
          writable: false,
        });
      } catch {
        // Ignore if already installed on the same window object.
      }
    },
    args: [PAGE_WORLD_ELEMENT_CONTEXT_KEY],
  });
}
