// The per-task mapping between original values and placeholders (specs/privacy-filter.md,
// "Placeholders and the mapping"). Held in memory only; never serialized.
import {
  PRIVACY_FILTER_PLACEHOLDER_PATTERN,
  PRIVACY_FILTER_PLACEHOLDER_PREFIX,
  type PrivacyFilterCategory,
} from "./categories.js";
import { detectPrivacyFilterSpans, type PrivacyFilterDetectorOptions } from "./detectors.js";

export const PRIVACY_FILTER_MAX_VALUES_PER_TASK = 20_000;
const MAX_RESERVED_LITERALS = 10_000;

export class PrivacyFilterCapacityError extends Error {
  constructor() {
    super("Privacy filter: too many distinct values to redact in this task.");
    this.name = "PrivacyFilterCapacityError";
  }
}

export interface PrivacyFilterMaskResult {
  text: string;
  /** Placeholders used in this text, in order of first appearance. */
  placeholders: string[];
}

export class PrivacyRedactionMap {
  private readonly placeholderByValue = new Map<string, string>();
  private readonly valueByPlaceholder = new Map<string, string>();
  private readonly nextNumberByPrefix = new Map<string, number>();
  /** Literal placeholder-shaped text seen in the user's content; never minted, never unmasked. */
  private readonly reserved = new Set<string>();

  constructor(private readonly maxValues = PRIVACY_FILTER_MAX_VALUES_PER_TASK) {}

  get size(): number {
    return this.valueByPlaceholder.size;
  }

  /** The original value of a placeholder this map minted, or undefined. */
  lookup(placeholder: string): string | undefined {
    return this.valueByPlaceholder.get(placeholder);
  }

  /** Masks every detection in `text`; the same value always gets the same placeholder. */
  mask(text: string, options: PrivacyFilterDetectorOptions): PrivacyFilterMaskResult {
    this.reserveLiterals(text);
    const detections = detectPrivacyFilterSpans(text, options);
    if (detections.length === 0) return { text, placeholders: [] };
    const placeholders: string[] = [];
    const seen = new Set<string>();
    let output = "";
    let cursor = 0;
    for (const detection of detections) {
      const placeholder = this.placeholderFor(detection.category, detection.value);
      output += text.slice(cursor, detection.start) + placeholder;
      cursor = detection.end;
      if (!seen.has(placeholder)) {
        seen.add(placeholder);
        placeholders.push(placeholder);
      }
    }
    output += text.slice(cursor);
    return { text: output, placeholders };
  }

  /**
   * Replaces placeholders this map minted with their values. With `json`, the value is escaped for
   * the inside of a JSON string (streamed tool arguments).
   */
  unmask(text: string, options: { json?: boolean } = {}): string {
    if (!text.includes("[") || this.valueByPlaceholder.size === 0) return text;
    return text.replace(PRIVACY_FILTER_PLACEHOLDER_PATTERN, (placeholder) => {
      const value = this.valueByPlaceholder.get(placeholder);
      if (value === undefined) return placeholder;
      return options.json ? JSON.stringify(value).slice(1, -1) : value;
    });
  }

  /**
   * The reverse of `unmask` for tool egress (specs/privacy-filter.md, "Tool egress"): replaces every
   * value this map minted a placeholder for with that placeholder, longest value first, in one pass
   * (a replaced placeholder is never scanned again).
   */
  remask(text: string): PrivacyFilterMaskResult {
    if (this.valueByPlaceholder.size === 0 || text.length === 0) return { text, placeholders: [] };
    const pattern = this.remaskPattern();
    const placeholders: string[] = [];
    const seen = new Set<string>();
    const output = text.replace(pattern, (value) => {
      const placeholder = this.placeholderByValue.get(value) ?? value;
      if (!seen.has(placeholder)) {
        seen.add(placeholder);
        placeholders.push(placeholder);
      }
      return placeholder;
    });
    return { text: output, placeholders };
  }

  private remaskCache: { size: number; pattern: RegExp } | null = null;

  private remaskPattern(): RegExp {
    if (this.remaskCache?.size === this.placeholderByValue.size) {
      this.remaskCache.pattern.lastIndex = 0;
      return this.remaskCache.pattern;
    }
    const values = [...this.placeholderByValue.keys()].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
    this.remaskCache = { size: this.placeholderByValue.size, pattern };
    return pattern;
  }

  private placeholderFor(category: PrivacyFilterCategory, value: string): string {
    const existing = this.placeholderByValue.get(value);
    if (existing) return existing;
    if (this.valueByPlaceholder.size >= this.maxValues) throw new PrivacyFilterCapacityError();
    const prefix = PRIVACY_FILTER_PLACEHOLDER_PREFIX[category];
    let number = this.nextNumberByPrefix.get(prefix) ?? 1;
    let placeholder = `[${prefix}_${number}]`;
    while (this.reserved.has(placeholder)) {
      number += 1;
      placeholder = `[${prefix}_${number}]`;
    }
    this.nextNumberByPrefix.set(prefix, number + 1);
    this.placeholderByValue.set(value, placeholder);
    this.valueByPlaceholder.set(placeholder, value);
    return placeholder;
  }

  private reserveLiterals(text: string): void {
    if (!text.includes("[")) return;
    for (const match of text.matchAll(PRIVACY_FILTER_PLACEHOLDER_PATTERN)) {
      if (this.reserved.size >= MAX_RESERVED_LITERALS) return;
      if (!this.valueByPlaceholder.has(match[0])) this.reserved.add(match[0]);
    }
  }
}
