import type { pinyin as PinyinFunction } from "pinyin-pro";
import { logger } from "@/logger.js";

const namePinyin = new Map<string, readonly string[]>();

// pinyin-pro (about 200 KB of dictionaries) is only needed to match a Latin query against a Han
// plugin name, so it loads on the first such search instead of with the first window
// (specs/desktop-build-contract.md, renderer eager set). Until it has loaded, that one match path
// answers "no match"; searches re-run when it arrives (usePluginSearchPinyinVersion).
let pinyinFunction: typeof PinyinFunction | null = null;
let pinyinLoad: Promise<void> | null = null;
let pinyinVersion = 0;
const pinyinListeners = new Set<() => void>();

function loadPinyin(): void {
  pinyinLoad ??= import("pinyin-pro").then(
    (module) => {
      pinyinFunction = module.pinyin;
      pinyinVersion += 1;
      for (const listener of pinyinListeners) listener();
    },
    (error: unknown) => {
      logger.warn("[pluginSearch] pinyin matching is unavailable", error);
    },
  );
}

/** Changes once, when pinyin matching becomes available; search results depend on it. */
export function getPluginSearchPinyinVersion(): number {
  return pinyinVersion;
}

export function subscribePluginSearchPinyin(listener: () => void): () => void {
  pinyinListeners.add(listener);
  return () => pinyinListeners.delete(listener);
}

/** Test seam: resolves when a pinyin load that was started has finished. */
export function whenPluginSearchPinyinSettled(): Promise<void> {
  return pinyinLoad ?? Promise.resolve();
}

function pinyinKeys(name: string, pinyin: typeof PinyinFunction): readonly string[] {
  const cached = namePinyin.get(name);
  if (cached) return cached;
  const syllables = pinyin(name, { toneType: "none", type: "array" });
  const keys = [syllables.join(""), syllables.map((part) => part[0] ?? "").join("")].map((key) =>
    key.toLowerCase().replace(/\s+/g, ""),
  );
  // The name comes from the up-to-date market, limiting cache to avoid long-term operation while retaining removed items.
  if (namePinyin.size >= 1000) namePinyin.clear();
  namePinyin.set(name, keys);
  return keys;
}

/** The Chinese brand name may only exist listing In translation; both pages generate phrases according to the same purpose name. */
export function pluginSearchMatches(
  query: string,
  text: readonly (string | undefined)[],
  names: readonly (string | undefined)[],
): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  if ([...text, ...names].some((value) => value?.toLowerCase().includes(keyword))) return true;
  const pinyinQuery = keyword.replace(/\s+/g, "");
  if (!/^[a-z]+$/.test(pinyinQuery)) return false;
  const hanNames = names.filter(
    (name): name is string => typeof name === "string" && /\p{Script=Han}/u.test(name),
  );
  if (hanNames.length === 0) return false;
  const pinyin = pinyinFunction;
  if (!pinyin) {
    loadPinyin();
    return false;
  }
  return hanNames.some((name) => pinyinKeys(name, pinyin).some((key) => key.includes(pinyinQuery)));
}
