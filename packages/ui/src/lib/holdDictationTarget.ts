/**
 * Dictation target for whichever text field the user is holding the mouse in
 * (specs/voice-hold-to-dictate-row2674.md). The transcript is only remembered while dictating; the
 * final text is inserted once, at the caret remembered when the hold began, so a partial result
 * never flickers into an editor (a Lexical composer, a controlled React input) mid-gesture.
 * Nothing but the transcript string passes through here: no audio, and nothing is persisted.
 */
import { dictationPrefix, type DictationTarget } from "@/lib/dictationInsertion.js";

type TextField = HTMLInputElement | HTMLTextAreaElement;

function isTextField(element: HTMLElement): element is TextField {
  const tag = element.tagName.toLowerCase();
  return tag === "input" || tag === "textarea";
}

function setNativeValue(field: TextField, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
}

export interface HoldDictationTarget extends DictationTarget {
  /** Points the target at the field the hold started in. Call before `begin`. */
  aim(element: HTMLElement | null): void;
}

export function createHoldDictationTarget(): HoldDictationTarget {
  let element: HTMLElement | null = null;
  let start = 0;
  let end = 0;
  let range: Range | null = null;
  let latest = "";
  return {
    aim(next) {
      element = next;
    },
    begin() {
      latest = "";
      range = null;
      const field = element;
      if (!field) return;
      if (isTextField(field)) {
        start = field.selectionStart ?? field.value.length;
        end = field.selectionEnd ?? start;
        return;
      }
      const selection = field.ownerDocument.defaultView?.getSelection();
      range = selection && selection.rangeCount > 0 && field.contains(selection.anchorNode)
        ? selection.getRangeAt(0).cloneRange()
        : null;
    },
    update(text) {
      latest = text;
    },
    commit() {
      const field = element;
      const text = latest.trim();
      latest = "";
      if (!field || !field.isConnected || !text) return;
      field.focus({ preventScroll: true });
      if (isTextField(field)) {
        const from = Math.min(start, field.value.length);
        const to = Math.min(Math.max(end, from), field.value.length);
        const piece = dictationPrefix(field.value.slice(0, from)) + text;
        field.setSelectionRange(from, to);
        const doc = field.ownerDocument;
        // execCommand keeps the browser's undo stack and fires real input events for every framework.
        if (typeof doc.execCommand !== "function" || !doc.execCommand("insertText", false, piece)) {
          setNativeValue(field, field.value.slice(0, from) + piece + field.value.slice(to));
          const caret = from + piece.length;
          field.setSelectionRange(caret, caret);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return;
      }
      const doc = field.ownerDocument;
      const selection = doc.defaultView?.getSelection();
      if (selection && range && field.contains(range.startContainer)) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      const before = range ? range.startContainer.textContent?.slice(0, range.startOffset) ?? "" : field.textContent ?? "";
      const piece = dictationPrefix(before) + text;
      if (typeof doc.execCommand !== "function" || !doc.execCommand("insertText", false, piece)) {
        field.append(doc.createTextNode(piece));
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    },
    revert() {
      latest = "";
    },
  };
}
