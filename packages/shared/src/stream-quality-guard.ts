/**
 * Stream quality guard.
 *
 * Open-weight models - and small on-device ones - can fall into a loop and keep emitting the same
 * words until the context window is spent. This watches the tail of a streamed turn and reports when
 * generation is stuck, so a turn can end instead of filling the transcript with the same sentence.
 *
 * The signals are the ones that survived testing against real loops, each of which defeated the
 * naive checks:
 *
 * - repeated block: three or more repeats of a 12+ character fragment, compared on letters and
 *   digits only, because loops glue words together ("output:The command" vs "output: The command");
 * - repeated word: four identical trailing words ("yes yes yes" is emphasis, four is a loop);
 * - repeated shingles: the same word quadruplets returning, which survives interleaved fragments
 *   ("... outputting CLEThe command ...") that defeat every word-level ratio;
 * - collapsed vocabulary: distinct words in the tail falling to a third of its length.
 *
 * All signals run on normalized text, so chunking does not matter: the same text fed one character
 * at a time or all at once produces the same verdict.
 */

export type RepetitionSensitivity = "strict" | "normal" | "off";

export interface StreamQualityOptions {
  repeatLimit?: number;
  phraseLimit?: number;
  minimumBlock?: number;
  tailWindow?: number;
  vocabularyWindow?: number;
  vocabularyRatio?: number;
}

export interface RepetitionVerdict {
  /** True when the stream should stop. */
  looping: boolean;
  /** Which signal fired, for diagnostics. */
  signal?: "block" | "phrase" | "shingles" | "vocabulary";
}

const DEFAULTS: Required<StreamQualityOptions> = {
  repeatLimit: 3,
  phraseLimit: 4,
  minimumBlock: 12,
  tailWindow: 512,
  vocabularyWindow: 40,
  vocabularyRatio: 1 / 3,
};

/** Options for a sensitivity level: strict trips earlier, off disables cutting entirely. */
export function optionsForSensitivity(
  sensitivity: RepetitionSensitivity,
  base: StreamQualityOptions = {},
): StreamQualityOptions | null {
  if (sensitivity === "off") return null;
  const merged = { ...DEFAULTS, ...base };
  if (sensitivity === "strict") {
    return { ...merged, repeatLimit: 2, phraseLimit: 3, vocabularyRatio: 0.4 };
  }
  return merged;
}

export class StreamQualityGuard {
  #text = "";
  readonly #options: Required<StreamQualityOptions>;

  constructor(options: StreamQualityOptions = {}) {
    this.#options = { ...DEFAULTS, ...options };
  }

  /** Adds generated text and reports whether the model is stuck. */
  observe(delta: string): RepetitionVerdict {
    this.#text += delta;
    if (this.#text.length > this.#options.tailWindow) {
      this.#text = this.#text.slice(-this.#options.tailWindow);
    }
    const signal =
      this.#repeatingBlock() ?? this.#repeatingPhrase() ?? this.#repeatingShingles() ?? this.#collapsedVocabulary();
    return signal ? { looping: true, signal } : { looping: false };
  }

  /**
   * Loops drift in spacing and case ("output:The command" vs "output: The command"), so block and
   * phrase matching compare normalized text: real repetition is noisy and exact matching missed
   * every observed loop on the first pass.
   */
  get #normalized(): string {
    return this.#text.toLowerCase().replace(/\s+/g, " ");
  }

  /** Letters and digits only: punctuation is not what repeats. */
  get #dense(): string {
    return this.#text.toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  get #words(): string[] {
    return this.#normalized.split(/[^a-z0-9]+/).filter(Boolean);
  }

  #repeatingBlock(): RepetitionVerdict["signal"] {
    const characters = this.#dense.split("");
    const { repeatLimit, minimumBlock } = this.#options;
    if (characters.length < minimumBlock * repeatLimit) return undefined;
    for (let blockLength = minimumBlock; blockLength <= Math.floor(characters.length / repeatLimit); blockLength += 1) {
      const block = characters.slice(-blockLength).join("");
      let repeats = 1;
      let index = characters.length - blockLength;
      while (index - blockLength >= 0 && characters.slice(index - blockLength, index).join("") === block) {
        repeats += 1;
        index -= blockLength;
        if (repeats >= repeatLimit) return "block";
      }
    }
    return undefined;
  }

  #repeatingPhrase(): RepetitionVerdict["signal"] {
    const words = this.#words;
    const { phraseLimit } = this.#options;
    if (words.length < phraseLimit) return undefined;
    const tail = words.slice(-phraseLimit);
    const last = tail[tail.length - 1];
    return tail.every((word) => word === last) ? "phrase" : undefined;
  }

  #repeatingShingles(): RepetitionVerdict["signal"] {
    const words = this.#words;
    if (words.length < 16) return undefined;
    const tail = words.slice(-32);
    const shingle = 4;
    if (tail.length <= shingle) return undefined;
    const seen = new Set<string>();
    let total = 0;
    for (let index = 0; index + shingle <= tail.length; index += 1) {
      seen.add(tail.slice(index, index + shingle).join(" "));
      total += 1;
    }
    return seen.size <= total * 0.5 ? "shingles" : undefined;
  }

  #collapsedVocabulary(): RepetitionVerdict["signal"] {
    const words = this.#words;
    const { vocabularyWindow, vocabularyRatio } = this.#options;
    if (words.length < vocabularyWindow) return undefined;
    const tail = words.slice(-vocabularyWindow);
    return new Set(tail).size <= tail.length * vocabularyRatio ? "vocabulary" : undefined;
  }
}
