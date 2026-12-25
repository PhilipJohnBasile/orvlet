import { useCallback, useRef, useState } from "react";
import type { MutableRefObject, SetStateAction } from "react";
import type { DraftAttachment } from "./app-model.js";

/** Keeps event handlers on the latest attachments while scheduling the corresponding render. */
export function useDraftAttachments(): {
  draftAttachmentsRef: MutableRefObject<DraftAttachment[]>;
  setDraftAttachments: (action: SetStateAction<DraftAttachment[]>) => void;
} {
  const [, setAttachments] = useState<DraftAttachment[]>([]);
  const draftAttachmentsRef = useRef<DraftAttachment[]>([]);
  const setDraftAttachments = useCallback((action: SetStateAction<DraftAttachment[]>) => {
    const nextAttachments =
      typeof action === "function" ? action(draftAttachmentsRef.current) : action;
    draftAttachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
  }, []);
  return { draftAttachmentsRef, setDraftAttachments };
}
