// What the page registered through `window.orvletAnnotations` (specs/browser-pane-refresh-2026-10.md,
// row 1815): received from the guest preload, validated again, kept for the page that registered it
// and dropped when the tab navigates to another document. Control values the user changes here are
// sent back to the page's own handler.
import { useCallback, useEffect, useState } from "react";
import {
  EMPTY_PAGE_ANNOTATION_REGISTRATION,
  PAGE_ANNOTATION_CONTROL_CHANNEL,
  PAGE_ANNOTATION_REGISTER_CHANNEL,
  isEmptyPageAnnotationRegistration,
  sanitizePageAnnotationRegistration,
  type PageAnnotationRegistration,
} from "@orvlet/shared/page-annotation-api";
import { browserPreviewDisplayUrl } from "@/lib/browserPreviewUrl.js";

export function usePageAnnotationApi(webview: ElectronWebviewTag | null): {
  registration: PageAnnotationRegistration;
  setControl: (id: string, value: string | boolean) => void;
} {
  const [state, setState] = useState<PageAnnotationRegistration | null>(null);

  useEffect(() => {
    if (!webview) return undefined;
    const onMessage = (event: ElectronWebviewIpcMessageEvent): void => {
      if (event.channel !== PAGE_ANNOTATION_REGISTER_CHANNEL) return;
      const registration = sanitizePageAnnotationRegistration(event.args[0]);
      try {
        if (!browserPreviewDisplayUrl(webview.getURL())) return;
      } catch {
        return;
      }
      setState(isEmptyPageAnnotationRegistration(registration) ? null : registration);
    };
    // A new document (not an in-page change) must register again.
    const onNavigate = (): void => setState(null);
    webview.addEventListener("ipc-message", onMessage);
    webview.addEventListener("did-navigate", onNavigate);
    return () => {
      webview.removeEventListener("ipc-message", onMessage);
      webview.removeEventListener("did-navigate", onNavigate);
    };
  }, [webview]);

  const setControl = useCallback(
    (id: string, value: string | boolean) => {
      if (!webview) return;
      setState((current) =>
        current
          ? {
              ...current,
              controls: current.controls.map((control) =>
                control.id === id ? ({ ...control, value } as typeof control) : control,
              ),
            }
          : current,
      );
      try {
        webview.send(PAGE_ANNOTATION_CONTROL_CHANNEL, { id, value });
      } catch {
        // The guest is gone or not ready; the displayed value is corrected by the next registration.
      }
    },
    [webview],
  );

  return { registration: state ?? EMPTY_PAGE_ANNOTATION_REGISTRATION, setControl };
}
