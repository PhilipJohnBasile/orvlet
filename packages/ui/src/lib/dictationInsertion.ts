/**
 * Live dictation text insertion (specs/voice-input.md). Each transcript event carries the whole
 * text of the session; the target replaces the range this session inserted with the new text, so
 * partial results appear at the cursor and corrections replace them.
 *
 * When the user edits or moves the cursor during dictation, the text inserted so far is kept and
 * later text continues at the new cursor (`DictationTextTracker.anchorLost`).
 */

/** An editor that dictation can write into. */
export interface DictationTarget {
  /** Remembers the cursor (a selection is replaced by the dictated text). */
  begin(): void;
  /** Shows the whole session transcript so far at the remembered position. */
  update(text: string): void;
  /** Keeps the inserted text. */
  commit(): void;
  /** Restores any selected text this session replaced and keeps the rest of the field. */
  revert(): void;
}

/** Splits the session transcript into the part already left behind and the part still tracked. */
export class DictationTextTracker {
  private base = "";
  private last = "";

  /** The text that belongs in the tracked range for this transcript. */
  segmentFor(text: string): string {
    this.last = text;
    const rest = text.startsWith(this.base) ? text.slice(this.base.length) : text.slice(Math.min(this.base.length, text.length));
    return this.base ? rest.replace(/^\s+/u, "") : rest;
  }

  /** The tracked range is gone (the user edited): what was shown stays, new text goes elsewhere. */
  anchorLost(): void {
    this.base = this.last;
  }
}

/** A space goes before dictated text unless the cursor follows whitespace or starts the text. */
export function dictationPrefix(textBeforeCursor: string): string {
  return textBeforeCursor.length === 0 || /\s$/u.test(textBeforeCursor) ? "" : " ";
}

export interface TextareaDictationAnchor {
  /** Start of the tracked range. */
  start: number;
  /** The exact text currently in the tracked range (prefix included). */
  inserted: string;
  /** Text originally selected and replaced by this session's first transcript. */
  replaced: string;
  prefix: string;
}

export interface TextareaDictationEdit {
  value: string;
  anchor: TextareaDictationAnchor;
  caret: number;
}

/**
 * Writes `segment` into a plain text value. With no anchor (or one that no longer matches the value)
 * the text goes to the selection `[selectionStart, selectionEnd]`, replacing it.
 */
export function applyTextareaDictation(input: {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  anchor: TextareaDictationAnchor | null;
  segment: string;
  maxLength?: number;
}): TextareaDictationEdit & { anchorLost: boolean } {
  const { value, anchor } = input;
  const anchorValid = isTextareaAnchorValid(value, anchor);
  let start: number;
  let end: number;
  let prefix: string;
  let replaced: string;
  if (anchor && anchorValid) {
    start = anchor.start;
    end = anchor.start + anchor.inserted.length;
    prefix = anchor.prefix;
    replaced = anchor.replaced;
  } else {
    start = Math.max(0, Math.min(input.selectionStart, value.length));
    end = Math.max(start, Math.min(input.selectionEnd, value.length));
    prefix = dictationPrefix(value.slice(0, start));
    replaced = value.slice(start, end);
  }
  let inserted = input.segment ? prefix + input.segment : "";
  if (input.maxLength !== undefined) {
    const room = input.maxLength - (value.length - (end - start));
    inserted = inserted.slice(0, Math.max(0, room));
  }
  const next = value.slice(0, start) + inserted + value.slice(end);
  return {
    value: next,
    anchor: { start, inserted, replaced, prefix },
    caret: start + inserted.length,
    anchorLost: anchor !== null && !anchorValid,
  };
}

export function isTextareaAnchorValid(value: string, anchor: TextareaDictationAnchor | null): boolean {
  return anchor !== null && value.slice(anchor.start, anchor.start + anchor.inserted.length) === anchor.inserted;
}

/** Restores the replaced range when the tracked dictation text is still intact. */
export function revertTextareaDictation(value: string, anchor: TextareaDictationAnchor | null): string {
  if (!anchor || !isTextareaAnchorValid(value, anchor)) return value;
  const end = anchor.start + anchor.inserted.length;
  return value.slice(0, anchor.start) + anchor.replaced + value.slice(end);
}
