// Restores placeholders in a streamed text whose chunks can split a placeholder
// (specs/privacy-filter.md, "Streaming"): `[EMA` + `IL_1]`.
import { PRIVACY_FILTER_PLACEHOLDER_MAX_LENGTH } from "./categories.js";

export interface PrivacyFilterUnmasker {
  unmask(text: string, options?: { json?: boolean }): string;
}

// A tail that could still grow into a placeholder: `[`, then capitals, then `_` and digits.
const OPEN_TAIL = /\[(?:[A-Z]{0,12}|[A-Z]{2,12}_\d{0,6})$/;

export class StreamingPlaceholderUnmasker {
  private pending = "";

  constructor(
    private readonly map: PrivacyFilterUnmasker,
    private readonly options: { json?: boolean } = {},
  ) {}

  /** Returns the text that can be released now; a possible placeholder start is held back. */
  push(chunk: string): string {
    const text = this.pending + chunk;
    this.pending = "";
    const open = text.lastIndexOf("[");
    if (open >= 0 && text.length - open < PRIVACY_FILTER_PLACEHOLDER_MAX_LENGTH) {
      const tail = text.slice(open);
      if (OPEN_TAIL.test(tail)) {
        this.pending = tail;
        return this.map.unmask(text.slice(0, open), this.options);
      }
    }
    return this.map.unmask(text, this.options);
  }

  /** Releases whatever is held (the stream ended, or the block closed). */
  flush(): string {
    const rest = this.pending;
    this.pending = "";
    return rest.length > 0 ? this.map.unmask(rest, this.options) : "";
  }

  get holding(): boolean {
    return this.pending.length > 0;
  }
}
