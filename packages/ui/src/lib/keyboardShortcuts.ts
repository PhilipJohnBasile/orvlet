export type KeyboardLayoutSnapshot = Pick<ReadonlyMap<string, string>, "get">;

interface KeyboardLayoutSource {
  keyboard?: {
    getLayoutMap?: () => Promise<KeyboardLayoutSnapshot>;
    addEventListener?: EventTarget["addEventListener"];
  };
}

export async function loadKeyboardLayoutMap(
  source: KeyboardLayoutSource = (globalThis.navigator ?? {}) as KeyboardLayoutSource,
): Promise<KeyboardLayoutSnapshot | undefined> {
  try {
    return await source.keyboard?.getLayoutMap?.();
  } catch {
    return undefined;
  }
}

let currentLayout: KeyboardLayoutSnapshot | undefined;
if (typeof window !== "undefined") {
  const source = (globalThis.navigator ?? {}) as KeyboardLayoutSource;
  let revision = 0;
  const refresh = (clear = false) => {
    const request = ++revision;
    if (clear) currentLayout = undefined;
    void loadKeyboardLayoutMap(source).then((layout) => {
      if (request === revision) currentLayout = layout;
    });
  };
  if (source.keyboard?.getLayoutMap) {
    refresh();
    source.keyboard.addEventListener?.("layoutchange", () => refresh(true));
    window.addEventListener("focus", () => refresh());
  }
}

export interface KeyboardShortcutPlatformInfo {
  platform?: string;
  userAgent?: string;
}

interface PrimaryShortcutKeyboardEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

function readNavigatorPlatformInfo(): KeyboardShortcutPlatformInfo {
  if (typeof navigator === "undefined") {
    return {};
  }

  return {
    platform: navigator.platform,
    userAgent: navigator.userAgent,
  };
}

export function isAppleKeyboardPlatform(
  platformInfo: KeyboardShortcutPlatformInfo = readNavigatorPlatformInfo(),
): boolean {
  const platform = platformInfo.platform?.toLowerCase() ?? "";
  const userAgent = platformInfo.userAgent ?? "";

  if (
    platform.includes("mac") ||
    platform.includes("iphone") ||
    platform.includes("ipad") ||
    platform.includes("ipod")
  ) {
    return true;
  }

  return /Mac|iPhone|iPad|iPod/.test(userAgent);
}

function getCommandModifierLabel(platformInfo?: KeyboardShortcutPlatformInfo): string {
  return isAppleKeyboardPlatform(platformInfo) ? "⌘" : "Ctrl";
}

function formatAppleShortcutLabel(...parts: string[]): string {
  return parts.join(" ");
}

export function formatCommandShortcutLabel(
  key: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
): string {
  const mod = getCommandModifierLabel(platformInfo);
  if (isAppleKeyboardPlatform(platformInfo)) {
    return formatAppleShortcutLabel(mod, formatShortcutKeyLabel(key));
  }
  return `${mod}+${key.toUpperCase()}`;
}

function formatShortcutKeyLabel(key: string): string {
  switch (key) {
    case "[":
      return "[";
    case "]":
      return "]";
    default:
      return key.toUpperCase();
  }
}

export function matchesPrimaryShortcut(
  event: PrimaryShortcutKeyboardEvent,
  key: string,
  platformInfo?: KeyboardShortcutPlatformInfo,
  layout: KeyboardLayoutSnapshot | undefined = currentLayout,
): boolean {
  return (
    matchesPrimaryModifier(event, platformInfo) &&
    !event.shiftKey &&
    !event.altKey &&
    matchesShortcutKey(event, key, layout)
  );
}

function matchesPrimaryModifier(
  event: PrimaryShortcutKeyboardEvent,
  platformInfo?: KeyboardShortcutPlatformInfo,
): boolean {
  const isApple = isAppleKeyboardPlatform(platformInfo);
  // The main short key is to be isolated by the platform. macOS of Ctrl Remaining to the system Emacs style of text editor,
  // Windows/Linux Only used Ctrl; Simultaneously press Ctrl and Command Remember the key to avoid mistakes.
  return isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function matchesCtrlShortcut(
  event: PrimaryShortcutKeyboardEvent,
  key: string,
  layout: KeyboardLayoutSnapshot | undefined = currentLayout,
): boolean {
  return (
    event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    matchesShortcutKey(event, key, layout)
  );
}

function matchesShortcutKey(
  event: Pick<PrimaryShortcutKeyboardEvent, "key" | "code">,
  key: string,
  layout: KeyboardLayoutSnapshot | undefined,
): boolean {
  const normalizedKey = key.toLowerCase();
  if (event.key.toLowerCase() === normalizedKey) {
    return true;
  }

  // Repair of the description: macOS Press up Option When participating in the combination key, event.key It may be rewrite to other characters by the current keyboard layout,
  // Directly to key compared to ⌥⌘B This type of short key is unfathomable. here is a layer supplement code Compatible, avoiding entry law/The layout impact.
  const mappedKey = event.code ? layout?.get(event.code)?.toLowerCase() : undefined;
  if (mappedKey === normalizedKey) return true;
  if (mappedKey && /^[a-z0-9[\]]$/u.test(mappedKey)) return false;

  const expectedCode = getExpectedShortcutCode(normalizedKey);
  return expectedCode != null && event.code === expectedCode;
}

function getExpectedShortcutCode(key: string): string | null {
  if (key.length === 1) {
    const lower = key.toLowerCase();
    if (lower >= "a" && lower <= "z") {
      return `Key${lower.toUpperCase()}`;
    }
    if (lower >= "0" && lower <= "9") {
      return `Digit${lower}`;
    }
  }

  switch (key) {
    case "[":
      return "BracketLeft";
    case "]":
      return "BracketRight";
    default:
      return null;
  }
}
