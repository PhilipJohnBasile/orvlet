// Incremental `<think>` / `<thinking>` tag splitter (`specs/qwen-execution-hardening.md`).
// Pure state machine supporting case-insensitive `<think>`/`<thinking>` tags, close-only template
// prefills, and orphan closing-tag stripping.

export const DEFAULT_THINK_CLOSE_ONLY_LOOKAHEAD_CHARS = 256;
/** Quiet time after which an undecided start of a text part is released as text. */
export const DEFAULT_THINK_CLOSE_ONLY_IDLE_RELEASE_MS = 1_500;
/** Longest time (ms) an undecided start is held even while chunks keep arriving. */
export const DEFAULT_THINK_CLOSE_ONLY_HOLD_MS = 1_500;

export type ThinkSegment = { kind: "text" | "reasoning"; text: string; closed?: boolean };

type Mode = "undecided" | "text" | "reasoning";

const OPEN_TAGS = ["<think>", "<thinking>"] as const;
const CLOSE_TAGS = ["</think>", "</thinking>"] as const;

interface TagMatch {
  readonly index: number;
  readonly length: number;
  readonly complete: boolean;
}

/**
 * Incremental splitter for one text part; emits text and reasoning segments in order.
 * Supports `<think>...</think>` and `<thinking>...</thinking>` case-insensitively, plus
 * optional stripping of orphan leading or post-timeout closing tags.
 */
export class ThinkTagSplitter {
  private mode: Mode;
  private buffer = "";
  private trimLeadingText = false;
  private stripLeadingOpenTag: boolean;
  private stripLeadingOrphanClose: boolean;
  private stripLateOrphanClose = false;
  private sawExplicitOpenTag = false;
  private activeCloseTag: string | undefined;

  constructor(
    detectCloseOnly: boolean,
    private readonly lookaheadChars = DEFAULT_THINK_CLOSE_ONLY_LOOKAHEAD_CHARS,
    options?: {
      assumeInitialReasoning?: boolean;
      stripLeadingOrphanCloseTag?: boolean;
    },
  ) {
    if (options?.assumeInitialReasoning) {
      this.mode = "reasoning";
      this.stripLeadingOpenTag = true;
      this.stripLeadingOrphanClose = false;
    } else {
      this.mode = detectCloseOnly ? "undecided" : "text";
      this.stripLeadingOpenTag = false;
      this.stripLeadingOrphanClose = options?.stripLeadingOrphanCloseTag === true;
    }
  }

  get isUndecided(): boolean {
    return this.mode === "undecided";
  }

  /** Stops waiting for a bare closing tag; buffered text is treated as ordinary text. */
  resolveAsText(allowOrphanCloseStrip = true): ThinkSegment[] {
    if (this.mode !== "undecided") return [];
    this.mode = "text";
    this.stripLateOrphanClose = allowOrphanCloseStrip;
    return this.drain();
  }

  push(delta: string): ThinkSegment[] {
    this.buffer += delta;
    return this.drain();
  }

  /** Emits everything still held back, closing an unterminated reasoning segment. */
  flush(): ThinkSegment[] {
    this.stripLeadingOpenTag = false;
    this.stripLeadingOrphanClose = false;
    const out = this.mode === "undecided" ? this.resolveAsText(false) : this.drain();
    if (this.buffer.length > 0) {
      out.push(...this.emit(this.mode === "reasoning" ? "reasoning" : "text", this.buffer));
      this.buffer = "";
    }
    if (this.mode === "reasoning") out.push({ kind: "reasoning", text: "", closed: true });
    this.mode = "text";
    return out;
  }

  private drain(): ThinkSegment[] {
    const out: ThinkSegment[] = [];
    for (;;) {
      if (this.mode === "undecided") {
        if (!this.decide(out)) return out;
        continue;
      }
      if (this.mode === "reasoning" && this.stripLeadingOpenTag) {
        const leading = this.buffer.trimStart();
        if (leading.length === 0) return out;
        const matchedOpen = matchLeadingTag(leading, OPEN_TAGS);
        if (matchedOpen === "partial") return out;
        if (matchedOpen) {
          this.buffer = leading.slice(matchedOpen.length);
          this.activeCloseTag = matchedOpen.toLowerCase() === "<thinking>" ? "</thinking>" : "</think>";
          this.sawExplicitOpenTag = true;
          this.stripLeadingOpenTag = false;
        } else {
          this.stripLeadingOpenTag = false;
        }
      }
      if (this.mode === "text" && this.stripLeadingOrphanClose) {
        const leading = this.buffer.trimStart();
        if (leading.length === 0) return out;
        const matchedClose = matchLeadingTag(leading, CLOSE_TAGS);
        if (matchedClose === "partial") return out;
        if (matchedClose) {
          this.buffer = leading.slice(matchedClose.length);
          this.trimLeadingText = true;
          this.stripLeadingOrphanClose = false;
          continue;
        }
        this.stripLeadingOrphanClose = false;
      }

      if (this.mode === "reasoning") {
        const closeCandidates = this.activeCloseTag ? [this.activeCloseTag] : CLOSE_TAGS;
        const match = findPotentialTag(this.buffer, closeCandidates);
        if (!match) {
          out.push(...this.emit("reasoning", this.buffer));
          this.buffer = "";
          return out;
        }
        out.push(...this.emit("reasoning", this.buffer.slice(0, match.index)));
        if (!match.complete) {
          this.buffer = this.buffer.slice(match.index);
          return out;
        }
        this.buffer = this.buffer.slice(match.index + match.length);
        out.push({ kind: "reasoning", text: "", closed: true });
        this.mode = "text";
        this.activeCloseTag = undefined;
        this.trimLeadingText = true;
        continue;
      }

      // Text mode: scan for open tags and (after close-only timeout) stray orphan close tags.
      const tagsToScan: readonly string[] =
        this.stripLateOrphanClose && !this.sawExplicitOpenTag
          ? [...OPEN_TAGS, ...CLOSE_TAGS]
          : OPEN_TAGS;
      const match = findPotentialTag(this.buffer, tagsToScan);
      if (!match) {
        out.push(...this.emit("text", this.buffer));
        this.buffer = "";
        return out;
      }
      out.push(...this.emit("text", this.buffer.slice(0, match.index)));
      if (!match.complete) {
        this.buffer = this.buffer.slice(match.index);
        return out;
      }
      const matchedText = this.buffer.slice(match.index, match.index + match.length).toLowerCase();
      this.buffer = this.buffer.slice(match.index + match.length);
      if (matchedText.startsWith("</")) {
        // Strip late orphan closing tag from visible text and trim leading break after it.
        this.stripLateOrphanClose = false;
        this.trimLeadingText = true;
      } else {
        this.mode = "reasoning";
        this.sawExplicitOpenTag = true;
        this.stripLateOrphanClose = false;
        this.activeCloseTag = matchedText === "<thinking>" ? "</thinking>" : "</think>";
      }
    }
  }

  /** Returns false while the start of the part is still ambiguous. */
  private decide(out: ThinkSegment[]): boolean {
    const leading = this.buffer.trimStart();
    if (leading.length === 0) return false;

    const leadingOpen = matchLeadingTag(leading, OPEN_TAGS);
    if (leadingOpen === "partial") return false;
    if (leadingOpen) {
      this.buffer = leading.slice(leadingOpen.length);
      this.mode = "reasoning";
      this.sawExplicitOpenTag = true;
      this.activeCloseTag = leadingOpen.toLowerCase() === "<thinking>" ? "</thinking>" : "</think>";
      return true;
    }

    const leadingClose = matchLeadingTag(leading, CLOSE_TAGS);
    if (leadingClose === "partial") return false;
    if (leadingClose) {
      // Empty-prefill orphan `</think>` / `</thinking>` at start of reply: strip cleanly.
      this.buffer = leading.slice(leadingClose.length);
      this.mode = "text";
      this.trimLeadingText = true;
      return true;
    }

    const closeMatch = findCompleteTag(this.buffer, CLOSE_TAGS);
    const openMatch = findCompleteTag(this.buffer, OPEN_TAGS);
    if (closeMatch && (!openMatch || closeMatch.index < openMatch.index)) {
      out.push(...this.emit("reasoning", this.buffer.slice(0, closeMatch.index)));
      out.push({ kind: "reasoning", text: "", closed: true });
      this.buffer = this.buffer.slice(closeMatch.index + closeMatch.length);
      this.mode = "text";
      this.trimLeadingText = true;
      return true;
    }
    if (openMatch || this.buffer.length >= this.lookaheadChars) {
      this.mode = "text";
      this.stripLateOrphanClose = !openMatch;
      return true;
    }
    return false;
  }

  private emit(kind: "text" | "reasoning", text: string): ThinkSegment[] {
    let value = text;
    if (kind === "text" && this.trimLeadingText) {
      value = value.trimStart();
      if (value.length > 0) this.trimLeadingText = false;
    }
    return value.length > 0 ? [{ kind, text: value }] : [];
  }
}

function matchLeadingTag(
  leading: string,
  tags: readonly string[],
): string | "partial" | undefined {
  const lower = leading.toLowerCase();
  let sawPartial = false;
  for (const tag of tags) {
    if (lower.startsWith(tag)) return tag;
    if (tag.startsWith(lower)) sawPartial = true;
  }
  return sawPartial ? "partial" : undefined;
}

function findCompleteTag(text: string, tags: readonly string[]): TagMatch | undefined {
  const lower = text.toLowerCase();
  let best: TagMatch | undefined;
  for (const tag of tags) {
    const index = lower.indexOf(tag);
    if (index === -1) continue;
    if (!best || index < best.index) {
      best = { index, length: tag.length, complete: true };
    }
  }
  return best;
}

/** Earliest complete or trailing partial tag match (case-insensitive). */
function findPotentialTag(text: string, tags: readonly string[]): TagMatch | undefined {
  const complete = findCompleteTag(text, tags);
  if (complete) return complete;
  const lower = text.toLowerCase();
  let bestStart: number | undefined;
  for (const tag of tags) {
    for (let length = Math.min(tag.length - 1, lower.length); length > 0; length -= 1) {
      if (tag.startsWith(lower.slice(lower.length - length))) {
        const start = lower.length - length;
        if (bestStart === undefined || start < bestStart) bestStart = start;
        break;
      }
    }
  }
  return bestStart === undefined
    ? undefined
    : { index: bestStart, length: text.length - bestStart, complete: false };
}
