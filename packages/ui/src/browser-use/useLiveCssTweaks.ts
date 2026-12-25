// Live CSS in the Browser pane (specs/browser-use.md, "Live CSS"): edits of picked elements are
// applied to the page with one style element and sent to the composer as a diff suggestion.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PickedWebElement, WebElementPickPurpose } from "@/hooks/useWebElementPicker.js";
import { describePickedElement } from "@/browser-use/useBrowserPageComments.js";
import {
  buildCssChangeDiff,
  buildLiveCssApplyScript,
  buildLiveCssStylesheet,
  effectiveCssChanges,
  pageKeyOfUrl,
  type LiveCssElementEdit,
} from "@/lib/liveCss.js";
import {
  createWebElementContextId,
  dispatchWebElementContextAddToChat,
  type WebElementContextPayload,
} from "@/lib/webElementContext.js";
import { logger } from "@/logger.js";

interface TrackedEdit extends LiveCssElementEdit {
  payload: WebElementContextPayload;
}

/** Sets one property of an element's edit, keeping the value it had when picked as `before`. Pure. */
export function setEditedProperty(
  edit: LiveCssElementEdit,
  property: string,
  after: string,
  computed: Record<string, string> | undefined,
): LiveCssElementEdit {
  const name = property.trim().toLowerCase();
  const existing = edit.changes.find((change) => change.property === name);
  const before = existing?.before ?? computed?.[name] ?? "";
  const others = edit.changes.filter((change) => change.property !== name);
  return { ...edit, changes: [...others, { property: name, before, after }] };
}

/** Composer payloads: one per element with effective changes and its diff. Pure. */
export function liveCssPayloads(edits: readonly TrackedEdit[]): WebElementContextPayload[] {
  return edits.flatMap((edit) => {
    const changes = effectiveCssChanges(edit.changes);
    if (changes.length === 0) return [];
    return [{ ...edit.payload, id: createWebElementContextId(), cssChanges: changes, cssDiff: buildCssChangeDiff(edit) }];
  });
}

export function useLiveCssTweaks(input: {
  executeJs: (script: string) => Promise<unknown>;
  pickElement: (purpose: WebElementPickPurpose) => Promise<PickedWebElement | null>;
  cancelPicking: () => Promise<void>;
  pickPurpose: WebElementPickPurpose | null;
  isReady: boolean;
  pageLoadCount: number;
  currentUrl: string;
  onApplyFailed?: () => void;
}) {
  const { executeJs, pickElement, cancelPicking, pickPurpose, isReady, pageLoadCount, currentUrl } = input;
  const pageKey = pageKeyOfUrl(currentUrl);
  const pageKeyRef = useRef(pageKey);
  pageKeyRef.current = pageKey;
  const [open, setOpen] = useState(false);
  const [allEdits, setEdits] = useState<TrackedEdit[]>([]);
  const [selection, setSelection] = useState<{ pageKey: string; selector: string } | null>(null);
  const edits = useMemo(() => allEdits.filter((edit) => pageKeyOfUrl(edit.pageUrl) === pageKey), [allEdits, pageKey]);
  const executeJsRef = useRef(executeJs);
  executeJsRef.current = executeJs;
  const onApplyFailedRef = useRef(input.onApplyFailed);
  onApplyFailedRef.current = input.onApplyFailed;

  const isSelecting = pickPurpose === "css";
  const selected = selection?.pageKey === pageKey ? edits.find((edit) => edit.selector === selection.selector) ?? null : null;

  const selectElement = useCallback(async () => {
    if (isSelecting) {
      await cancelPicking();
      return;
    }
    const picked = await pickElement("css");
    const selector = picked?.payload.selector;
    if (!picked || picked.isCurrent?.() === false || !selector || pageKeyRef.current !== pageKey || pageKeyOfUrl(picked.payload.pageUrl) !== pageKey) return;
    setEdits((items) =>
      items.some((item) => item.selector === selector && pageKeyOfUrl(item.pageUrl) === pageKey)
        ? items
        : [
            ...items,
            {
              selector,
              pageUrl: picked.payload.pageUrl,
              label: describePickedElement(picked.payload),
              changes: [],
              payload: picked.payload,
            },
          ],
    );
    setSelection({ pageKey, selector });
  }, [cancelPicking, isSelecting, pageKey, pickElement]);

  const setProperty = useCallback((selector: string, property: string, value: string) => {
    if (pageKeyRef.current !== pageKey) return;
    setEdits((items) =>
      items.map((item) =>
        item.selector === selector && pageKeyOfUrl(item.pageUrl) === pageKey
          ? { ...item, ...setEditedProperty(item, property, value, item.payload.computedStyles) }
          : item,
      ),
    );
  }, [pageKey]);

  const reset = useCallback(() => {
    setEdits((items) => items.filter((item) => pageKeyOfUrl(item.pageUrl) !== pageKey));
    setSelection(null);
  }, [pageKey]);

  const stylesheet = useMemo(() => buildLiveCssStylesheet(edits), [edits]);
  const appliedRef = useRef(false);
  useEffect(() => {
    if (!isReady) return;
    // Nothing is injected until there is something to apply or to remove.
    if (!stylesheet && !appliedRef.current) return;
    appliedRef.current = Boolean(stylesheet);
    void executeJsRef.current(buildLiveCssApplyScript(stylesheet, pageKey)).catch((error: unknown) => {
      logger.debug("[live-css] applying the style failed", { error: String(error) });
      onApplyFailedRef.current?.();
    });
    // pageLoadCount re-applies after a reload.
  }, [isReady, pageKey, pageLoadCount, stylesheet]);

  /** Adds the changes to the composer; returns how many elements were sent. The edits stay. */
  const sendChanges = useCallback((): number => {
    const payloads = liveCssPayloads(edits);
    for (const payload of payloads) dispatchWebElementContextAddToChat(payload);
    return payloads.length;
  }, [edits]);

  const changedCount = edits.filter((edit) => effectiveCssChanges(edit.changes).length > 0).length;

  return {
    open,
    setOpen,
    toggleOpen: () => setOpen((value) => !value),
    edits,
    selected,
    selectSelector: (selector: string) => setSelection({ pageKey, selector }),
    isSelecting,
    selectElement,
    setProperty,
    reset,
    sendChanges,
    changedCount,
  };
}

export type LiveCssTweaksState = ReturnType<typeof useLiveCssTweaks>;
