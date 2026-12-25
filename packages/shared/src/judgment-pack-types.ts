import type { CanonInput } from "./soul-canons.js";

/** One built-in judgment pack: a soul canon shipped as data (specs/judgment-packs.md). */
export interface JudgmentPack {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly canon: CanonInput;
}
