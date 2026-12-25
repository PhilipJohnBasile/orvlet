// Page comments in the Browser pane (specs/browser-use.md, "Page comments"): the user picks an
// element, writes a comment, and sends all comments to the composer. State lives in this tab's
// view only; numbered pins are drawn in the page while comments for it exist.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EMPTY_PAGE_ANNOTATION_REGISTRATION,
  buildPageAnnotationContext,
  type PageAnnotationRegistration,
} from "@orvlet/shared/page-annotation-api";
import type { PickedWebElement, WebElementPickPurpose } from "@/hooks/useWebElementPicker.js";
import { buildPagePinsScript, pageKeyOfUrl, type PagePin } from "@/lib/liveCss.js";
import {
  createWebElementContextId,
  isWebElementContextCurrent,
  dispatchWebElementContextAddToChat,
  type WebElementContextPayload,
} from "@/lib/webElementContext.js";
import { logger } from "@/logger.js";

export interface BrowserPageComment {
  id: string;
  number: number;
  pageKey: string;
  payload: WebElementContextPayload;
  text: string;
  isCurrent?: () => boolean;
}

/** A short name for an element: tag plus accessible name or text. Pure. */
export function describePickedElement(
  payload: Pick<WebElementContextPayload, "tagName" | "accessibleName" | "text">,
): string {
  const name = (payload.accessibleName || payload.text || "").replace(/\s+/gu, " ").trim();
  const shortName = name.length > 40 ? `${name.slice(0, 40)}…` : name;
  return shortName
    ? `${payload.tagName.toLowerCase()} “${shortName}”`
    : payload.tagName.toLowerCase();
}

/** Pins for the page that is shown: the comments of that page with a selector. Pure. */
export function pinsForPage(
  comments: readonly BrowserPageComment[],
  currentUrl: string,
): PagePin[] {
  const key = pageKeyOfUrl(currentUrl);
  return comments
    .filter((comment) => comment.pageKey === key && comment.payload.selector)
    .map((comment) => ({ number: comment.number, selector: comment.payload.selector! }));
}

/** Payloads sent to the composer: one web element reference per comment. Pure. */
export function commentPayloads(
  comments: readonly BrowserPageComment[],
): WebElementContextPayload[] {
  return comments
    .filter((comment) => comment.text.trim() && isWebElementContextCurrent(comment))
    .map((comment) => ({
      ...comment.payload,
      id: createWebElementContextId(),
      comment: comment.text.trim(),
      ...(comment.isCurrent ? { isCurrent: comment.isCurrent } : {}),
    }));
}

export function useBrowserPageComments(input: {
  executeJs: (script: string) => Promise<unknown>;
  pickElement: (purpose: WebElementPickPurpose, options?: { selector?: string }) => Promise<PickedWebElement | null>;
  /** What the page registered through window.orvletAnnotations (row 1815). */
  registration?: PageAnnotationRegistration;
  cancelPicking: () => Promise<void>;
  pickPurpose: WebElementPickPurpose | null;
  currentUrl: string;
  isReady: boolean;
  /** Increments whenever the page finished loading (pins are redrawn). */
  pageLoadCount: number;
}) {
  const { executeJs, pickElement, cancelPicking, pickPurpose, currentUrl, isReady, pageLoadCount } =
    input;
  const registration = input.registration ?? EMPTY_PAGE_ANNOTATION_REGISTRATION;
  const [comments, setComments] = useState<BrowserPageComment[]>([]);
  const [draft, setDraft] = useState<
    (WebElementContextPayload & { isCurrent?: () => boolean }) | null
  >(null);
  // The page-registered target the draft was started from (row 1815).
  const [draftTargetId, setDraftTargetId] = useState<string | undefined>(undefined);
  const nextNumberRef = useRef(1);
  const executeJsRef = useRef(executeJs);
  executeJsRef.current = executeJs;

  const isCommenting = pickPurpose === "comment";

  const toggleCommenting = useCallback(async () => {
    if (isCommenting) {
      await cancelPicking();
      return;
    }
    const picked = await pickElement("comment");
    if (picked && picked.isCurrent?.() !== false) {
      setDraftTargetId(undefined);
      setDraft({ ...picked.payload, isCurrent: picked.isCurrent });
    }
  }, [cancelPicking, isCommenting, pickElement]);

  /** Starts a comment on a region the page registered as a selection target (row 1815). */
  const annotateTarget = useCallback(
    async (targetId: string) => {
      const target = registration.targets.find((entry) => entry.id === targetId);
      if (!target) return;
      const picked = await pickElement("comment", { selector: target.selector });
      if (picked && picked.isCurrent?.() !== false) {
        setDraftTargetId(targetId);
        setDraft({ ...picked.payload, isCurrent: picked.isCurrent });
      }
    },
    [pickElement, registration.targets],
  );

  const saveDraft = useCallback(
    (text: string, presetId?: string) => {
      if (!draft || !text.trim() || !isWebElementContextCurrent(draft)) return false;
      const number = nextNumberRef.current;
      nextNumberRef.current += 1;
      const pageAnnotation = buildPageAnnotationContext(registration, { ...(draftTargetId ? { targetId: draftTargetId } : {}), ...(presetId ? { presetId } : {}) });
      setComments((items) => [
        ...items,
        {
          id: createWebElementContextId(),
          number,
          pageKey: pageKeyOfUrl(draft.pageUrl),
          payload: pageAnnotation ? { ...draft, pageAnnotation } : draft,
          text: text.trim(),
          isCurrent: draft.isCurrent,
        },
      ]);
      setDraft(null);
      setDraftTargetId(undefined);
      return true;
    },
    [draft, draftTargetId, registration],
  );

  const cancelDraft = useCallback(() => {
    setDraft(null);
    setDraftTargetId(undefined);
  }, []);

  const removeComment = useCallback((id: string) => {
    setComments((items) => items.filter((item) => item.id !== id));
  }, []);

  const editComment = useCallback((id: string, text: string) => {
    setComments((items) => items.map((item) => (item.id === id ? { ...item, text } : item)));
  }, []);

  const clearComments = useCallback(() => {
    setComments([]);
    nextNumberRef.current = 1;
  }, []);

  /** Attaches current comments and retains stale feedback; returns how many were attached. */
  const sendComments = useCallback((): number => {
    const currentComments = comments.filter(
      (comment) => comment.text.trim() && isWebElementContextCurrent(comment),
    );
    const payloads = commentPayloads(currentComments);
    const sentIds = new Set<string>();
    for (const [index, payload] of payloads.entries()) {
      if (dispatchWebElementContextAddToChat(payload)) sentIds.add(currentComments[index]!.id);
    }
    if (sentIds.size > 0) {
      if (sentIds.size === comments.length) nextNumberRef.current = 1;
      setComments((items) => items.filter((comment) => !sentIds.has(comment.id)));
    }
    return sentIds.size;
  }, [comments]);

  const pins = useMemo(() => pinsForPage(comments, currentUrl), [comments, currentUrl]);
  const hadPinsRef = useRef(false);
  useEffect(() => {
    if (!isReady) return;
    // Nothing is injected while there are no pins and none were drawn before.
    if (pins.length === 0 && !hadPinsRef.current) return;
    hadPinsRef.current = pins.length > 0;
    void executeJsRef.current(buildPagePinsScript(pins, currentUrl)).catch((error: unknown) => {
      logger.debug("[browser-comments] drawing pins failed", { error: String(error) });
    });
    // pageLoadCount redraws after a reload.
  }, [currentUrl, isReady, pins, pageLoadCount]);

  return {
    comments,
    draft,
    isCommenting,
    toggleCommenting,
    saveDraft,
    annotateTarget,
    draftTargetId,
    cancelDraft,
    removeComment,
    editComment,
    clearComments,
    sendComments,
    currentPageKey: pageKeyOfUrl(currentUrl),
  };
}

export type BrowserPageCommentsState = ReturnType<typeof useBrowserPageComments>;
