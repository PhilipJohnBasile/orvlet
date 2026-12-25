import { toast } from "@/components/ui/toast.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { readWebElementComponentContext } from "@/lib/webElementComponentContext.js";
import { browserPreviewDisplayUrl } from "@/lib/browserPreviewUrl.js";
import { logger } from "@/logger.js";
import {
  dispatchWebElementContextAddToChat,
  isWebElementContextPayload,
  type WebElementContextPayload,
} from "@/lib/webElementContext.js";
import {
  buildCancelWebElementPickerScript,
  buildWebElementPickerScript,
  type WebElementPickerScriptLabels,
  type WebElementPickerScriptResult,
} from "@/lib/webElementPickerScript.js";

/** What the running picker is for (specs/browser-use.md, "Pick element, page comments and live CSS"). */
export type WebElementPickPurpose = "context" | "comment" | "css";

export interface PickedWebElement {
  payload: WebElementContextPayload;
  /** Rechecked by consumers after awaiting the picker; never serialized with page content. */
  isCurrent?: () => boolean;
  /** The page's viewport in CSS pixels when the element was picked. */
  viewport?: { width: number; height: number };
}

interface UseWebElementPickerOptions {
  /** Runs a script in the page (`<webview>.executeJavaScript`) and returns its result. */
  executeJs: (script: string) => Promise<unknown>;
  workspacePath: string;
  workspaceIdentity?: string;
  labels?: Partial<WebElementPickerScriptLabels>;
  /** Called after Pick element added an element to the composer (the element crop). */
  onContextPicked?: (picked: PickedWebElement) => void;
  captureValidity?: () => () => boolean;
  enabled?: boolean;
}

function isWebElementPickerScriptResult(result: unknown): result is WebElementPickerScriptResult {
  if (typeof result !== "object" || result === null) {
    return false;
  }

  const candidate = result as WebElementPickerScriptResult;
  return (
    candidate.status === "cancelled" ||
    (candidate.status === "selected" &&
      typeof candidate.element === "object" &&
      candidate.element !== null)
  );
}

function buildPayload(params: {
  result: Extract<WebElementPickerScriptResult, { status: "selected" }>;
  workspacePath: string;
  workspaceIdentity?: string;
}): WebElementContextPayload | null {
  const payload: WebElementContextPayload = {
    ...params.result.element,
    pageUrl: browserPreviewDisplayUrl(params.result.element.pageUrl),
    ...(params.result.element.pageTitle ? { pageTitle: browserPreviewDisplayUrl(params.result.element.pageTitle) } : {}),
    component: readWebElementComponentContext(params.result.element.component),
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
  };

  return isWebElementContextPayload(payload) ? payload : null;
}

function sanitizeUrlForLog(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/u)[0] ?? "";
  }
}

function readViewport(result: WebElementPickerScriptResult): PickedWebElement["viewport"] {
  if (result.status !== "selected" || !result.viewport) return undefined;
  const { width, height } = result.viewport;
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
    ? { width, height }
    : undefined;
}

export function useWebElementPicker({
  executeJs,
  workspacePath,
  workspaceIdentity,
  labels,
  onContextPicked,
  captureValidity,
  enabled = true,
}: UseWebElementPickerOptions) {
  const [purpose, setPurpose] = useState<WebElementPickPurpose | null>(null);
  const activePickerRunRef = useRef(0);
  // executeJs may change on every render; a ref keeps the callbacks below stable.
  const executeJsRef = useRef(executeJs);
  executeJsRef.current = executeJs;
  const onContextPickedRef = useRef(onContextPicked);
  onContextPickedRef.current = onContextPicked;
  const captureValidityRef = useRef(captureValidity);
  captureValidityRef.current = captureValidity;

  const cancelPicking = useCallback(async () => {
    activePickerRunRef.current += 1;
    setPurpose(null);

    try {
      await executeJsRef.current(buildCancelWebElementPickerScript());
    } catch (error) {
      logger.debug("[UnifiedBrowserView] cancelling the element picker failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  /** Runs the picker once; resolves with the picked element, or null when cancelled or replaced. */
  const pickElement = useCallback(
    async (nextPurpose: WebElementPickPurpose, pickOptions?: { selector?: string }): Promise<PickedWebElement | null> => {
      const isCurrent = captureValidityRef.current?.() ?? (() => true);
      if (!enabled || !isCurrent()) return null;
      const runId = activePickerRunRef.current + 1;
      activePickerRunRef.current = runId;
      setPurpose(nextPurpose);
      logger.info("[UnifiedBrowserView] element picker started", { purpose: nextPurpose });
      try {
        const result = await executeJsRef.current(
          buildWebElementPickerScript({ ...(labels ? { labels } : {}), ...(pickOptions?.selector ? { preselectSelector: pickOptions.selector } : {}) }),
        );
        if (activePickerRunRef.current !== runId || !isCurrent()) return null;
        if (!isWebElementPickerScriptResult(result)) {
          logger.warn("[UnifiedBrowserView] the element picker returned an unknown result");
          return null;
        }
        if (result.status === "cancelled") return null;
        const payload = buildPayload({ result, workspacePath, workspaceIdentity });
        if (!payload) {
          logger.warn("[UnifiedBrowserView] the picked element is invalid and was dropped");
          return null;
        }
        const viewport = readViewport(result);
        return { payload, isCurrent, ...(viewport ? { viewport } : {}) };
      } finally {
        if (activePickerRunRef.current === runId) setPurpose(null);
      }
    },
    [enabled, labels, workspaceIdentity, workspacePath],
  );

  const startPicking = useCallback(async () => {
    try {
      const picked = await pickElement("context");
      if (!picked || picked.isCurrent?.() === false) return;
      if (!dispatchWebElementContextAddToChat(picked.payload, picked.isCurrent)) {
        toast(
          "The element could not be attached. Open the current composer or remove a reference and try again.",
          { variant: "warning" },
        );
        return;
      }
      logger.info("[UnifiedBrowserView] a page element was added to the chat", {
        tagName: picked.payload.tagName,
        url: sanitizeUrlForLog(picked.payload.pageUrl),
      });
      onContextPickedRef.current?.(picked);
    } catch (error) {
      logger.warn("[UnifiedBrowserView] the element picker failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }, [pickElement]);

  const isPicking = purpose === "context";

  useEffect(() => {
    if (!enabled) void cancelPicking();
  }, [cancelPicking, enabled]);

  const togglePicking = useCallback(async () => {
    if (isPicking) {
      await cancelPicking();
      return;
    }
    await startPicking();
  }, [cancelPicking, isPicking, startPicking]);

  useEffect(() => {
    if (!purpose) {
      return;
    }

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }

      event.preventDefault();
      // The page's own Escape handler cancels when the page has focus; this one covers focus in
      // the toolbar, so the mode never stays on because of where the focus is.
      void cancelPicking();
    };

    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown, true);
    };
  }, [cancelPicking, purpose]);

  useEffect(() => {
    return () => {
      void cancelPicking();
    };
  }, [cancelPicking]);

  return {
    cancelPicking,
    isPicking,
    pickPurpose: purpose,
    pickElement,
    startPicking,
    togglePicking,
  };
}
