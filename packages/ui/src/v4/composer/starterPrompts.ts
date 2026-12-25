// Starter prompts and one-time tips of the new layout (specs/ui-redesign.md, row P1-4;
// specs/prompt-suggestions.md). Pure plus a tiny local store.

/** Generic starters: they fill the slots the capability starters and specific chips leave free. */
export const STARTER_PROMPTS: readonly string[] = [
  "Summarize a document I give you",
  "Explain this code",
  "Plan my week",
];

/** A starter chip: `label` is what the chip shows, `insert` is the only thing picking it puts in the composer. */
export interface StarterPrompt {
  readonly id: string;
  readonly label: string;
  readonly insert: string;
}

/**
 * Local values the composer already holds. Nothing here is read for the starters alone: the Browser
 * Use state comes from the plugin list other composer controls loaded, the change count from the
 * workspace's Git status, and `canvas` from the desktop's design-canvas opener.
 */
export interface StarterCapabilities {
  /** The bundled Browser Use plugin is enabled. False while the plugin list is unknown. */
  readonly browserUseEnabled: boolean;
  /**
   * This window is the desktop on a local workspace, where a council can be convened from a draft.
   * (The design canvas is not offered as a starter: starters only show in a draft, where `/design`
   * is refused until a task exists.)
   */
  readonly canvas: boolean;
  readonly uncommittedChanges: number;
}

export const CAPABILITY_STARTERS = {
  review: { id: "review", label: "Review my uncommitted changes", insert: "Review my uncommitted changes and point out problems" },
  browser: {
    id: "browser",
    label: "Research a website in the built-in browser",
    insert: "Use the built-in browser to open and summarize ",
  },
  council: { id: "council", label: "Ask several models and compare", insert: "/council " },
} as const satisfies Record<string, StarterPrompt>;

const MAX_STARTER_CHIPS = 4;

/**
 * The starters for an empty composer, capability starters first, then the generic ones, never more than
 * four. A capability starter appears only when what it shows is available here.
 */
export function starterPromptsFor(capabilities: StarterCapabilities): StarterPrompt[] {
  const starters: StarterPrompt[] = [];
  if (capabilities.uncommittedChanges > 0) starters.push(CAPABILITY_STARTERS.review);
  if (capabilities.browserUseEnabled) starters.push(CAPABILITY_STARTERS.browser);
  if (capabilities.canvas) starters.push(CAPABILITY_STARTERS.council);
  for (const [index, text] of STARTER_PROMPTS.entries()) starters.push({ id: `generic-${index}`, label: text, insert: text });
  return starters.slice(0, MAX_STARTER_CHIPS);
}

export type TipId = "slash" | "mention" | "tool";

export const TIP_TEXT: Readonly<Record<TipId, string>> = {
  slash: "Type / for commands, skills and prompts.",
  mention: "Type @ to add a file, folder or knowledge collection.",
  tool: "Tools ask before they run. Choose Allow once, or set it for this task.",
};

export const TIPS_STORAGE_KEY = "orvlet-tips-shown:v1";

type TipStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): TipStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readShownTips(storage: TipStorage | null = defaultStorage()): Set<TipId> {
  try {
    const parsed = JSON.parse(storage?.getItem(TIPS_STORAGE_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is TipId => id === "slash" || id === "mention" || id === "tool") : []);
  } catch {
    return new Set();
  }
}

/** A tip appears once: true the first time, false ever after (also when storage is unavailable after the first call in this run). */
export function claimTip(id: TipId, storage: TipStorage | null = defaultStorage()): boolean {
  const shown = readShownTips(storage);
  if (shown.has(id)) return false;
  shown.add(id);
  try {
    storage?.setItem(TIPS_STORAGE_KEY, JSON.stringify([...shown]));
  } catch {
    // No writable storage: the tip may repeat on the next launch.
  }
  return true;
}
