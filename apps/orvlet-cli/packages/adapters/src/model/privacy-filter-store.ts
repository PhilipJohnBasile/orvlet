// Per-task privacy filter mappings of this agent process (specs/privacy-filter.md, "Placeholders
// and the mapping"). Memory only: nothing here is written to disk, logged or sent anywhere.
import {
  PrivacyRedactionMap,
  mapPrivacyFilterStrings,
  type PrivacyFilterBuiltinCategory,
  type PrivacyFilterEgressGuard,
  type PrivacyFilterDetection,
  type PrivacyFilterMaskResult,
} from "@orvlet/shared/privacy-filter";
import type { PrivacyNeuralDetector } from "./privacy-neural-detector.js";

export const PRIVACY_FILTER_MAX_TASKS = 256;
/** Masked texts cached per task, by total characters of the cached originals. */
const MASK_CACHE_MAX_CHARS = 16 * 1024 * 1024;
const MAX_PARENT_HOPS = 16;

export interface PrivacyFilterScope {
  sessionId: string;
  parentSessionId?: string;
}

export interface PrivacyFilterMaskOptions {
  categories: readonly PrivacyFilterBuiltinCategory[];
  terms: readonly string[];
  /** The optional local neural lane (specs/privacy-filter.md, "Neural detection"). */
  neural?: {
    detector: PrivacyNeuralDetector;
    /**
     * Refuse the request when the detector cannot run (specs/privacy-filter.md, "Failure: don't send").
     * Defaults to true; only `false` falls back to the deterministic detectors.
     */
    requireDetection?: boolean;
  };
}

/** Neural spans cached per task, by total characters of the cached texts. */
const NEURAL_CACHE_MAX_CHARS = 16 * 1024 * 1024;

export class PrivacyFilterTask {
  readonly map = new PrivacyRedactionMap();
  private cache = new Map<string, PrivacyFilterMaskResult>();
  private cacheChars = 0;
  private cacheKey = "";
  private neuralSpans = new Map<string, readonly PrivacyFilterDetection[]>();
  private neuralChars = 0;

  /** Texts the neural lane has not looked at yet. */
  needsNeural(text: string): boolean {
    return text.trim().length > 0 && !this.neuralSpans.has(text);
  }

  rememberNeural(text: string, spans: readonly PrivacyFilterDetection[]): void {
    if (this.neuralChars + text.length > NEURAL_CACHE_MAX_CHARS) {
      this.neuralSpans = new Map();
      this.neuralChars = 0;
    }
    this.neuralSpans.set(text, spans);
    this.neuralChars += text.length;
  }

  /** Masks one text; results are cached per detection settings so a long history is not rescanned. */
  mask(text: string, options: PrivacyFilterMaskOptions): PrivacyFilterMaskResult {
    if (text.length === 0) return { text, placeholders: [] };
    const neural = options.neural ? this.neuralSpans.get(text) : undefined;
    // A text the neural lane could not look at is masked deterministically and not cached, so it is
    // looked at again when the lane works (it is never cached as if names had been checked).
    if (options.neural && neural === undefined) {
      return this.map.mask(text, { categories: options.categories, terms: options.terms });
    }
    const key = `${options.categories.join(",")}\u0000${options.terms.join("\u0001")}\u0000${options.neural ? "neural" : ""}`;
    if (key !== this.cacheKey) {
      this.cache = new Map();
      this.cacheChars = 0;
      this.cacheKey = key;
    }
    const cached = this.cache.get(text);
    if (cached) return cached;
    const result = this.map.mask(text, {
      categories: options.categories,
      terms: options.terms,
      ...(neural ? { neural } : {}),
    });
    if (this.cacheChars + text.length > MASK_CACHE_MAX_CHARS) {
      this.cache = new Map();
      this.cacheChars = 0;
    }
    this.cache.set(text, result);
    this.cacheChars += text.length;
    return result;
  }
}

export class PrivacyFilterTaskStore {
  private readonly tasks = new Map<string, PrivacyFilterTask>();
  private readonly parentOf = new Map<string, string>();

  /** The mapping of the task the scope's session belongs to; a child session joins its parent's. */
  taskFor(scope: PrivacyFilterScope | undefined): PrivacyFilterTask {
    if (!scope?.sessionId) return new PrivacyFilterTask();
    if (scope.parentSessionId && scope.parentSessionId !== scope.sessionId) {
      this.parentOf.delete(scope.sessionId);
      this.parentOf.set(scope.sessionId, scope.parentSessionId);
      while (this.parentOf.size > PRIVACY_FILTER_MAX_TASKS * 16) {
        this.parentOf.delete(this.parentOf.keys().next().value as string);
      }
    }
    const root = this.rootOf(scope.sessionId);
    let task = this.tasks.get(root);
    if (task) {
      this.tasks.delete(root);
    } else {
      task = new PrivacyFilterTask();
    }
    this.tasks.set(root, task);
    while (this.tasks.size > PRIVACY_FILTER_MAX_TASKS) {
      const oldest = this.tasks.keys().next().value as string;
      this.tasks.delete(oldest);
    }
    return task;
  }

  /** The value of a placeholder minted for the task of `sessionId`, if it is still in memory. */
  reveal(sessionId: string, placeholder: string): string | undefined {
    return this.tasks.get(this.rootOf(sessionId))?.map.lookup(placeholder);
  }

  clear(): void {
    this.tasks.clear();
    this.parentOf.clear();
  }

  /**
   * Tool egress (specs/privacy-filter.md, "Tool egress"): puts the placeholders of the session's
   * task back into a tool input before the tool sends it off this Mac. Read only: it neither
   * creates a task nor changes the least-recently-used order.
   */
  readonly egressGuard: PrivacyFilterEgressGuard = {
    protect: (sessionId, input) => {
      const task = this.tasks.get(this.rootOf(sessionId));
      if (!task || task.map.size === 0) return undefined;
      const placeholders = new Set<string>();
      const protectedInput = mapPrivacyFilterStrings(input, (text) => {
        const result = task.map.remask(text);
        for (const placeholder of result.placeholders) placeholders.add(placeholder);
        return result.placeholders.length > 0 ? result.text : text;
      });
      return placeholders.size > 0 ? { input: protectedInput, placeholders: [...placeholders] } : undefined;
    },
  };

  private rootOf(sessionId: string): string {
    let current = sessionId;
    for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
      const parent = this.parentOf.get(current);
      if (!parent || parent === sessionId) return current;
      current = parent;
    }
    return current;
  }
}

/** The process-wide store; the agent process serves one Host. */
export const privacyFilterTaskStore = new PrivacyFilterTaskStore();

export function revealPrivacyFilterPlaceholder(sessionId: string, placeholder: string): string | null {
  return privacyFilterTaskStore.reveal(sessionId, placeholder) ?? null;
}
