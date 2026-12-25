/**
 * Dictation target for a plain `<textarea>` whose value is React state (specs/voice-input.md,
 * "Inserting text"): used by Quick Entry and the review comment field. The state setter stays the
 * single owner of the value; this only writes the transcript at the remembered cursor.
 */
import { useEffect, useMemo, type RefObject } from "react";
import {
  applyTextareaDictation,
  DictationTextTracker,
  isTextareaAnchorValid,
  revertTextareaDictation,
  type DictationTarget,
  type TextareaDictationAnchor,
} from "@/lib/dictationInsertion.js";

export function useTextareaDictationTarget(
  fieldRef: RefObject<HTMLTextAreaElement | null>,
  setText: (value: string) => void,
  maxLength: number,
): DictationTarget {
  const target = useMemo(() => {
    let anchor: TextareaDictationAnchor | null = null;
    let tracker = new DictationTextTracker();
    let shortestInsertedLength: number | null = null;
    const write = (value: string, caret: number) => {
      const field = fieldRef.current;
      if (field) field.value = value;
      setText(value);
      const writtenStart = field?.selectionStart ?? null;
      const writtenEnd = field?.selectionEnd ?? null;
      requestAnimationFrame(() => {
        const current = fieldRef.current;
        // A newer edit or selection (typing, a selected range, the next dictation) wins over this
        // write's deferred caret (specs/voice-input.md, "Inserting text").
        if (!current || current.value !== value) return;
        if (current.selectionStart !== writtenStart || current.selectionEnd !== writtenEnd) return;
        current.setSelectionRange(caret, caret);
      });
    };
    const restoreMaxLength = () => {
      if (fieldRef.current) fieldRef.current.maxLength = maxLength;
    };
    return {
      begin() {
        anchor = null;
        tracker = new DictationTextTracker();
        shortestInsertedLength = null;
        restoreMaxLength();
      },
      update(text: string) {
        const field = fieldRef.current;
        if (!field) return;
        if (anchor && !isTextareaAnchorValid(field.value, anchor)) {
          tracker.anchorLost();
          anchor = null;
          shortestInsertedLength = null;
        }
        const edit = applyTextareaDictation({
          value: field.value,
          selectionStart: field.selectionStart,
          selectionEnd: field.selectionEnd,
          anchor,
          segment: tracker.segmentFor(text),
          maxLength,
        });
        shortestInsertedLength = shortestInsertedLength === null
          ? edit.anchor.inserted.length
          : Math.min(shortestInsertedLength, edit.anchor.inserted.length);
        anchor = edit.anchor;
        write(edit.value, edit.caret);
        // A cancelled session restores the original selection. Reserve that text's capacity
        // against concurrent typing, while allowing any capacity the field had before dictation.
        // A longer transcript may temporarily exceed this lower native limit, so never set it
        // below the already displayed value. Recompute from the shortest segment: transcript
        // corrections can shrink after the user has typed elsewhere.
        const recoverableLength = Math.min(shortestInsertedLength, anchor.replaced.length);
        const rollbackLimit = Math.max(0, maxLength - anchor.replaced.length + recoverableLength);
        field.maxLength = Math.max(rollbackLimit, edit.value.length);
      },
      commit() {
        anchor = null;
        shortestInsertedLength = null;
        restoreMaxLength();
      },
      revert() {
        const field = fieldRef.current;
        const current = anchor;
        anchor = null;
        shortestInsertedLength = null;
        if (field && current) write(revertTextareaDictation(field.value, current), current.start);
        restoreMaxLength();
      },
    };
  }, [fieldRef, maxLength, setText]);
  useEffect(() => () => {
    if (fieldRef.current) fieldRef.current.maxLength = maxLength;
  }, [fieldRef, maxLength]);
  return target;
}
