// Element feedback (specs/element-feedback.md): the pure resolution of an element anchor against
// the snapshot of the current file, and the items of a feedback message. Browser-safe.
import { formatMediaTime } from "./element-feedback-markup.js";
import { resolveCellTarget } from "./element-feedback-resolve-cell.js";
import {
  ELEMENT_FEEDBACK_MOVED_MIN_CHARS,
  ELEMENT_FEEDBACK_NEAR_CONTEXT_CHARS,
  ELEMENT_FEEDBACK_VALUE_MAX_CHARS,
  elementPercentLabel,
  elementTargetLabel,
  elementTargetMatchesKind,
  textTargetAt,
  type ElementAnchorLike,
  type ElementResolution,
  type ElementResolutionState,
  type ElementSnapshot,
  type ImageRegionElementTarget,
  type MarkupElementTarget,
  type TimeRangeElementTarget,
  type ElementTarget,
  type SlideObjectElementTarget,
  type TextElementTarget,
} from "./element-feedback.js";

function contextBefore(text: string, position: number, prefix: string): boolean {
  if (!prefix) return position === 0;
  return text.slice(Math.max(0, position - prefix.length), position) === prefix;
}

function contextAfter(text: string, end: number, suffix: string): boolean {
  if (!suffix) return end === text.length;
  return text.slice(end, end + suffix.length) === suffix;
}

function occurrences(text: string, quote: string, limit = 1_000): number[] {
  const found: number[] = [];
  let index = text.indexOf(quote);
  while (index >= 0 && found.length < limit) {
    found.push(index);
    index = text.indexOf(quote, index + 1);
  }
  return found;
}

const textAt = textTargetAt;

/** The stored context nearest the quote on one side, cut at the nearest line break (which it keeps). */
function nearPrefix(prefix: string): string {
  const near = prefix.slice(-ELEMENT_FEEDBACK_NEAR_CONTEXT_CHARS);
  const lineBreak = near.lastIndexOf("\n");
  return lineBreak >= 0 ? near.slice(lineBreak) : near;
}

function nearSuffix(suffix: string): string {
  const near = suffix.slice(0, ELEMENT_FEEDBACK_NEAR_CONTEXT_CHARS);
  const lineBreak = near.indexOf("\n");
  return lineBreak >= 0 ? near.slice(0, lineBreak + 1) : near;
}

/**
 * Whether a unique occurrence whose full context changed is still the same text (moved): the quote
 * was unique when the comment was made, the nearest context on both sides is unchanged up to the
 * nearest line break, and quote and matched context are long enough to be distinctive. Anything
 * else (one side only, a short quote such as "TBD", a quote that occurred more than once) could be
 * an unrelated copy and is never treated as moved.
 */
function nearContextHolds(target: TextElementTarget, text: string, at: number): boolean {
  if (target.occurrences !== 1) return false;
  const end = at + target.quote.length;
  const before = nearPrefix(target.prefix);
  const after = nearSuffix(target.suffix);
  const beforeHolds = before ? contextBefore(text, at, before) : at === 0 || text[at - 1] === "\n";
  const afterHolds = after ? contextAfter(text, end, after) : end === text.length || text[end] === "\n";
  const matched = before.replace("\n", "").length + target.quote.length + after.replace("\n", "").length;
  return beforeHolds && afterHolds && matched >= ELEMENT_FEEDBACK_MOVED_MIN_CHARS;
}

function resolveText(target: TextElementTarget, text: string): ElementResolution {
  const { quote, prefix, suffix, start } = target;
  const end = start + quote.length;
  if (text.slice(start, end) === quote && contextBefore(text, start, prefix) && contextAfter(text, end, suffix)) {
    return { state: "current", detail: "The text is unchanged.", location: target };
  }
  const found = occurrences(text, quote);
  const full = found.filter((index) => contextBefore(text, index, prefix) && contextAfter(text, index + quote.length, suffix));
  if (full.length === 1) {
    const at = full[0]!;
    return { state: "moved", detail: `The text moved to character ${at + 1}.`, location: textAt(text, at, at + quote.length) };
  }
  if (full.length > 1) {
    return { state: "stale", detail: `The quoted text appears ${full.length} times with the same surrounding text. Select it again.` };
  }
  if (found.length === 1) {
    const at = found[0]!;
    if (nearContextHolds(target, text, at)) {
      return {
        state: "moved",
        detail: `The text moved to character ${at + 1}; the text around it changed.`,
        location: textAt(text, at, at + quote.length),
      };
    }
    return {
      state: "stale",
      detail: "The quoted text appears once, but the text around it changed; it may be another copy. Review it and re-anchor.",
      location: textAt(text, at, at + quote.length),
    };
  }
  if (found.length > 1) {
    return { state: "stale", detail: `The quoted text appears ${found.length} times and none has the same surrounding text. Select it again.` };
  }
  // The quote is gone. When its surrounding text is still there, the quote was rewritten.
  if (prefix.length >= 8 && suffix.length >= 8) {
    const before = occurrences(text, prefix, 2);
    if (before.length === 1) {
      const from = before[0]! + prefix.length;
      const after = text.indexOf(suffix, from);
      if (after >= from && after - from <= Math.max(256, quote.length * 4) && occurrences(text, suffix, 2).length === 1) {
        const replaced = text.slice(from, after);
        return {
          state: "stale",
          detail: replaced.trim() ? "The quoted text was changed." : "The quoted text was removed; the text around it remains.",
          ...(replaced.trim() ? { location: textAt(text, from, after) } : {}),
        };
      }
    }
  }
  return { state: "deleted", detail: "The quoted text is no longer in the file." };
}

function resolveSlideObject(target: SlideObjectElementTarget, snapshot: ElementSnapshot): ElementResolution {
  // The slide is found by its id, never by its position: another slide at the same position is unrelated.
  const slide = snapshot.slides?.find((entry) => entry.slideId === target.slideId);
  if (!slide) return { state: "deleted", detail: `Slide ${target.slideIndex + 1} of the comment was deleted.` };
  const object = slide.objects.find((entry) => entry.id === target.objectId);
  if (!object) return { state: "deleted", detail: `"${target.objectName}" was deleted from the slide.` };
  const location: SlideObjectElementTarget = {
    ...target,
    slideIndex: slide.index,
    objectName: object.name.slice(0, 256),
    objectType: object.type.slice(0, 32),
    text: object.text.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
  };
  if (location.text !== target.text) return { state: "stale", detail: "The object's text changed.", location };
  if (slide.index !== target.slideIndex) {
    return { state: "moved", detail: `The slide moved from position ${target.slideIndex + 1} to ${slide.index + 1}.`, location };
  }
  return { state: "current", detail: "The object is unchanged.", location };
}

function resolveImageRegion(target: ImageRegionElementTarget, snapshot: ElementSnapshot): ElementResolution {
  if (!snapshot.image) return { state: "deleted", detail: "The file is no longer an image." };
  if (snapshot.sha256 === target.imageSha256) return { state: "current", detail: "The image is unchanged.", location: target };
  const { width, height } = snapshot.image;
  return {
    state: "stale",
    detail:
      width === target.width && height === target.height
        ? "The image changed since the comment. Check that the region still shows the same thing."
        : `The image changed since the comment (${target.width}×${target.height} to ${width}×${height}). Check the region.`,
    location: { ...target, imageSha256: snapshot.sha256, width, height },
  };
}

function resolveMarkupElement(target: MarkupElementTarget, snapshot: ElementSnapshot): ElementResolution {
  // Found by its id only: an element at the same position or under the same screen coordinates is unrelated.
  const matches = (snapshot.elements ?? []).filter((element) => element.id === target.elementId);
  if (matches.length === 0) return { state: "deleted", detail: `The element #${target.elementId} no longer exists.` };
  if (matches.length > 1) {
    return { state: "stale", detail: `More than one element now has the id "${target.elementId}". Give it a unique id and re-anchor.` };
  }
  const element = matches[0]!;
  const location: MarkupElementTarget = {
    ...target,
    tag: element.tag.slice(0, 64),
    text: element.text.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
  };
  if (element.tag !== target.tag) {
    return { state: "stale", detail: `The element #${target.elementId} is now a <${element.tag}> instead of a <${target.tag}>.`, location };
  }
  if (location.text !== target.text) return { state: "stale", detail: "The element's text changed.", location };
  return { state: "current", detail: "The element is unchanged.", location };
}

function resolveTimeRange(target: TimeRangeElementTarget, snapshot: ElementSnapshot): ElementResolution {
  if (!snapshot.media) return { state: "deleted", detail: "The file is no longer audio or video." };
  if (snapshot.sha256 === target.mediaSha256) return { state: "current", detail: "The media is unchanged.", location: target };
  const durationMs = snapshot.media.durationMs;
  if (durationMs > 0 && target.startMs >= durationMs) {
    return {
      state: "deleted",
      detail: `The media is now ${formatMediaTime(durationMs)} long; the commented time ${formatMediaTime(target.startMs)} is past its end.`,
    };
  }
  const endMs = durationMs > 0 ? Math.min(target.endMs, durationMs) : target.endMs;
  return {
    state: "stale",
    detail:
      durationMs === target.durationMs
        ? "The media changed since the comment. Check that the scene at this time is still the one you meant."
        : `The media changed since the comment (${formatMediaTime(target.durationMs)} to ${formatMediaTime(durationMs)}). Check the scene at this time.`,
    location: { ...target, mediaSha256: snapshot.sha256, durationMs, endMs },
  };
}

/** Resolves an element anchor against the file as it is now (`null`: the file is missing or unreadable). */
export function resolveElementAnchor(anchor: ElementAnchorLike, snapshot: ElementSnapshot | null): ElementResolution {
  if (!snapshot) return { state: "deleted", detail: "The file no longer exists or cannot be read." };
  if (snapshot.kind !== anchor.documentKind || !elementTargetMatchesKind(snapshot.kind, anchor.target)) {
    return { state: "deleted", detail: "The file is no longer the same kind of document." };
  }
  const target = anchor.target;
  switch (target.type) {
    case "text":
      return resolveText(target, snapshot.text ?? "");
    case "cell":
      return resolveCellTarget(target, snapshot);
    case "slideObject":
      return resolveSlideObject(target, snapshot);
    case "imageRegion":
      return resolveImageRegion(target, snapshot);
    case "markupElement":
      return resolveMarkupElement(target, snapshot);
    case "timeRange":
      return resolveTimeRange(target, snapshot);
    case "pdfRegion":
      return target.pdfSha256 === snapshot.sha256
        ? { state: "current", detail: "The PDF is unchanged.", location: target }
        : { state: "stale", detail: "The PDF changed since the comment; the page and region may no longer match.", location: target };
    case "notebookCell": {
      const cell = snapshot.notebook?.cells.find((entry) => entry.id === target.cellId);
      if (!cell) return { state: "deleted", detail: `The cell "${target.cellId}" is no longer in the notebook.` };
      if (cell.source.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) === target.source) return { state: "current", detail: "The cell is unchanged.", location: target };
      return {
        state: "stale",
        detail: "The cell's source changed since the comment.",
        location: { ...target, cellKind: cell.kind, source: cell.source.slice(0, ELEMENT_FEEDBACK_VALUE_MAX_CHARS) },
      };
    }
  }
}

/** The quoted content of an element (the text, cell value or object text; "" for a region). */
// ---------------------------------------------------------------------------------------------
// Feedback task message
// ---------------------------------------------------------------------------------------------

export const ELEMENT_FEEDBACK_TASK_HEADER =
  "Address this element feedback. Change only the elements named below and leave everything else in each file unchanged. Apply the changes with the EditDocumentElements tool: one call per file, with the SHA-256 stated as checked when this task was created as expected_sha256 and each item's edit target plus its new content. The tool refuses when the file changed after the review; then stop and say which file changed. Say which items you addressed.";

/** The element as the EditDocumentElements tool takes it (without the new content), or null when it cannot be edited. */
export function elementEditTargetFor(target: ElementTarget): Record<string, unknown> | null {
  switch (target.type) {
    case "text":
      return {
        type: "text",
        quote: target.quote,
        start: target.start,
        prefix: target.prefix,
        suffix: target.suffix,
        ...(target.occurrences !== undefined ? { occurrences: target.occurrences } : {}),
      };
    case "cell":
      // A rectangle is not a single cell an edit tool can address.
      if (target.endCell) return null;
      return {
        type: "cell",
        sheet: target.sheet,
        cell: target.cell,
        value: target.value,
        ...(target.rowKey !== undefined ? { row_key: target.rowKey } : {}),
        ...(target.columnKey !== undefined ? { column_key: target.columnKey } : {}),
        ...(target.rowFingerprint !== undefined ? { row_fingerprint: target.rowFingerprint } : {}),
        ...(target.columnFingerprint !== undefined ? { column_fingerprint: target.columnFingerprint } : {}),
      };
    case "slideObject":
      return { type: "slideObject", slide_id: target.slideId, object_id: target.objectId, text: target.text };
    case "markupElement":
      return { type: "markupElement", element_id: target.elementId, text: target.text };
    case "imageRegion":
      return { type: "imageRegion", x: target.x, y: target.y, w: target.w, h: target.h };
    case "timeRange":
    case "notebookCell":
    case "pdfRegion":
      return null;
  }
}

function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** One item of the feedback message: file, file hash, element and its current location, content and the comment. */
export function describeElementFeedbackItem(
  index: number,
  anchor: ElementAnchorLike,
  body: string,
  resolution?: ElementResolution & { currentSha256?: string },
): string {
  const target = anchor.target;
  const lines = [`## Item ${index}`, `File: ${anchor.path}`, `File SHA-256 at the comment: ${anchor.documentSha256}`];
  if (resolution?.currentSha256) lines.push(`File SHA-256 checked when this task was created: ${resolution.currentSha256}`);
  lines.push(`Element: ${elementTargetLabel(target)}`);
  if (resolution && resolution.state === "moved" && resolution.location) {
    lines.push(`Now at: ${elementTargetLabel(resolution.location)} (${resolution.detail})`);
  }
  switch (target.type) {
    case "text":
      lines.push(`Quote:\n${quoteLines(target.quote)}`);
      break;
    case "cell":
      lines.push(`Value: ${JSON.stringify(target.value)}`);
      if (target.rowKey) lines.push(`Row label: ${JSON.stringify(target.rowKey)}`);
      if (target.columnKey) lines.push(`Column header: ${JSON.stringify(target.columnKey)}`);
      break;
    case "slideObject":
      lines.push(`Slide id: ${target.slideId}; object id: ${target.objectId} (${target.objectType})`);
      if (target.text) lines.push(`Object text:\n${quoteLines(target.text)}`);
      break;
    case "imageRegion":
      lines.push(
        `Region of the ${target.width}×${target.height} image: x ${elementPercentLabel(target.x)}, y ${elementPercentLabel(target.y)}, width ${elementPercentLabel(target.w)}, height ${elementPercentLabel(target.h)} (image SHA-256 ${target.imageSha256})`,
      );
      break;
    case "markupElement":
      lines.push(`Element id: ${target.elementId} (<${target.tag}>)`);
      if (target.text) lines.push(`Element text:\n${quoteLines(target.text)}`);
      break;
    case "pdfRegion":
      lines.push(`Region of page ${target.page}: x ${elementPercentLabel(target.x)}, y ${elementPercentLabel(target.y)}, width ${elementPercentLabel(target.w)}, height ${elementPercentLabel(target.h)} (PDF SHA-256 ${target.pdfSha256})`);
      break;
    case "notebookCell":
      lines.push(`Cell id: ${target.cellId} (${target.cellKind})`);
      if (target.source) lines.push(`Cell source:\n${quoteLines(target.source)}`);
      break;
    case "timeRange":
      lines.push(
        `Time range of the ${formatMediaTime(target.durationMs)} media: ${formatMediaTime(target.startMs)} to ${formatMediaTime(target.endMs)} (media SHA-256 ${target.mediaSha256})`,
      );
      break;
  }
  const current = resolution && (resolution.state === "moved" || resolution.state === "current") && resolution.location ? resolution.location : target;
  const editTarget = elementEditTargetFor(current);
  lines.push(
    editTarget
      ? `Edit target (EditDocumentElements): ${JSON.stringify(editTarget)}`
      : "Edit target: none (time ranges and notebook cells are reviewed, not edited by element; describe the change instead).",
  );
  lines.push(`Comment:\n${body.trim()}`);
  return lines.join("\n");
}

/** Whether a comment in this state may go into a feedback task without being re-anchored first. */
export function elementFeedbackIncludable(state: ElementResolutionState): boolean {
  return state === "current" || state === "moved";
}

/** The resolution of one element comment of a task, as the host returns it. */
