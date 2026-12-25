// Keyboard-driven transcript selection (specs/keyboard-navigation.md, "Transcript selection", row 2416). Pure DOM:
// the browser's own `Selection.modify` moves or extends the selection by character, word, line or line boundary, and
// page motions scroll the transcript by a screen and place the selection at the same screen position. The
// selection is the ordinary text selection, so Copy and the existing "quote selection" actions work on it.

export type TranscriptMotion = "wordBack" | "wordForward" | "lineUp" | "lineDown" | "lineStart" | "lineEnd" | "pageUp" | "pageDown";

const TURN_UNIT_SELECTOR = "[data-v4-turn-unit]";

interface ModifiableSelection extends Selection {
  modify(alter: "move" | "extend", direction: "forward" | "backward", granularity: string): void;
}

let active = false;
let extending = false;

export function isTranscriptSelectionActive(): boolean {
  return active;
}
export function isTranscriptSelectionExtending(): boolean {
  return extending;
}
export function setTranscriptSelectionActive(next: boolean): void {
  active = next;
  if (!next) extending = false;
}
export function toggleTranscriptSelectionExtending(): boolean {
  extending = !extending;
  return extending;
}

/** True when keyboard focus is in a text field, where the field's own motions apply. */
export function isEditableFocus(doc: Document = document): boolean {
  const element = doc.activeElement as HTMLElement | null;
  if (!element) return false;
  const tag = element.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable;
}

function scrollParent(element: HTMLElement): HTMLElement {
  let node: HTMLElement | null = element.parentElement;
  while (node) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return document.scrollingElement as HTMLElement;
}

/** The turn unit that holds the selection, else the unit nearest the middle of the screen. */
export function transcriptRoot(doc: Document = document): HTMLElement | null {
  const units = Array.from(doc.querySelectorAll<HTMLElement>(TURN_UNIT_SELECTOR));
  if (units.length === 0) return null;
  const first = units[0]!;
  return scrollParent(first);
}

function rangeFromPoint(doc: Document, x: number, y: number): Range | null {
  if (typeof doc.caretRangeFromPoint === "function") return doc.caretRangeFromPoint(x, y);
  const position = (doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint?.(x, y);
  if (!position) return null;
  const range = doc.createRange();
  range.setStart(position.offsetNode, position.offset);
  range.collapse(true);
  return range;
}

function insideTranscript(root: HTMLElement, node: Node | null): boolean {
  return Boolean(node && root.contains(node) && (node instanceof Element ? node : node.parentElement)?.closest(TURN_UNIT_SELECTOR));
}

/** Puts the caret at the first text visible in the transcript when no selection is inside it. */
function ensureCaret(root: HTMLElement, selection: Selection, doc: Document): boolean {
  if (selection.rangeCount > 0 && insideTranscript(root, selection.focusNode)) return true;
  const box = root.getBoundingClientRect();
  for (let offset = 12; offset < Math.min(box.height, 600); offset += 24) {
    const range = rangeFromPoint(doc, box.left + Math.min(box.width / 2, 200), box.top + offset);
    if (range && insideTranscript(root, range.startContainer)) {
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    }
  }
  return false;
}

function revealFocus(root: HTMLElement, selection: Selection): void {
  const node = selection.focusNode;
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return;
  const box = element.getBoundingClientRect();
  const view = root.getBoundingClientRect();
  if (box.top < view.top + 8) root.scrollBy({ top: box.top - view.top - 24 });
  else if (box.bottom > view.bottom - 8) root.scrollBy({ top: box.bottom - view.bottom + 24 });
}

/** Applies one motion; returns false when there is no transcript or no place to put the caret. */
export function applyTranscriptMotion(motion: TranscriptMotion, doc: Document = document): boolean {
  const root = transcriptRoot(doc);
  const selection = doc.defaultView?.getSelection() as ModifiableSelection | null | undefined;
  if (!root || !selection) return false;
  if (!ensureCaret(root, selection, doc)) return false;
  const alter = extending ? "extend" : "move";
  switch (motion) {
    case "wordBack":
      selection.modify(alter, "backward", "word");
      break;
    case "wordForward":
      selection.modify(alter, "forward", "word");
      break;
    case "lineUp":
      selection.modify(alter, "backward", "line");
      break;
    case "lineDown":
      selection.modify(alter, "forward", "line");
      break;
    case "lineStart":
      selection.modify(alter, "backward", "lineboundary");
      break;
    case "lineEnd":
      selection.modify(alter, "forward", "lineboundary");
      break;
    case "pageUp":
    case "pageDown": {
      const focusElement = selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode?.parentElement;
      const before = focusElement?.getBoundingClientRect();
      const delta = (motion === "pageDown" ? 1 : -1) * Math.max(120, Math.floor(root.clientHeight * 0.9));
      root.scrollBy({ top: delta });
      const view = root.getBoundingClientRect();
      const y = Math.min(Math.max((before?.top ?? view.top + view.height / 2), view.top + 8), view.bottom - 8);
      const x = Math.min(Math.max(before?.left ?? view.left + 24, view.left + 8), view.right - 8);
      const range = rangeFromPoint(doc, x, y);
      if (range && insideTranscript(root, range.startContainer)) {
        if (extending) selection.extend(range.startContainer, range.startOffset);
        else {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      break;
    }
  }
  revealFocus(root, selection);
  return true;
}
