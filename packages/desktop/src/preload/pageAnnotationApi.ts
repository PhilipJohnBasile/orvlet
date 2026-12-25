// The page-side annotation API of the built-in browser (specs/browser-pane-refresh-2026-10.md,
// row 1815). The embedded browser guest preload exposes `window.orvletAnnotations` to every page:
//
//   orvletAnnotations.register({ targets, metadata, presets, controls, onControlChange })
//   orvletAnnotations.unregister()
//
// The registration is validated and bounded here, then sent to the Orvlet pane (the host of the
// <webview>); it is shown only when the user annotates the page. A control changed in the pane calls
// the page's `onControlChange(id, value)`. The page gets no data back except those control values.
import {
  PAGE_ANNOTATION_REGISTER_CHANNEL,
  sanitizePageAnnotationRegistration,
  type PageAnnotationRegistration,
} from "@orvlet/shared/page-annotation-api";

export interface PageAnnotationApi {
  register(config: unknown): void;
  unregister(): void;
}

export interface PageAnnotationBridge {
  api: PageAnnotationApi;
  /** A control value chosen in the Orvlet pane; forwarded only for a control the page registered. */
  handleControl(payload: unknown): void;
}

export function createPageAnnotationBridge(deps: {
  sendToHost(channel: string, payload: PageAnnotationRegistration): void;
}): PageAnnotationBridge {
  let registration: PageAnnotationRegistration | null = null;
  let onControlChange: ((id: string, value: string | boolean) => void) | null = null;
  return {
    api: {
      register(config) {
        const sanitized = sanitizePageAnnotationRegistration(config);
        const callback = typeof config === "object" && config !== null ? (config as { onControlChange?: unknown }).onControlChange : undefined;
        onControlChange = typeof callback === "function" ? (callback as (id: string, value: string | boolean) => void) : null;
        registration = sanitized;
        deps.sendToHost(PAGE_ANNOTATION_REGISTER_CHANNEL, sanitized);
      },
      unregister() {
        registration = null;
        onControlChange = null;
        deps.sendToHost(PAGE_ANNOTATION_REGISTER_CHANNEL, sanitizePageAnnotationRegistration(undefined));
      },
    },
    handleControl(payload) {
      if (!registration || !onControlChange || typeof payload !== "object" || payload === null) return;
      const { id, value } = payload as { id?: unknown; value?: unknown };
      const control = registration.controls.find((entry) => entry.id === id);
      if (!control) return;
      if (control.type === "toggle" && typeof value === "boolean") {
        control.value = value;
        callSafely(onControlChange, control.id, value);
      } else if (control.type === "select" && typeof value === "string" && control.options.includes(value)) {
        control.value = value;
        callSafely(onControlChange, control.id, value);
      }
    },
  };
}

function callSafely(callback: (id: string, value: string | boolean) => void, id: string, value: string | boolean): void {
  try {
    callback(id, value);
  } catch {
    // A page handler that throws cannot affect the pane.
  }
}
