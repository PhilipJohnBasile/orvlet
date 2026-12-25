/**
 * Saved browser shortcuts data model and validation (specs/browser-use.md).
 * Enables saving, organizing, and launching frequently visited URLs or local dev endpoints.
 */

export interface BrowserShortcut {
  id: string;
  title: string;
  url: string;
  description?: string;
  category?: string;
  icon?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BrowserShortcutInput {
  title: string;
  url: string;
  description?: string;
  category?: string;
  icon?: string;
}

export const TID_BROWSER_SHORTCUTS_DIALOG = "browser-shortcuts-dialog";
export const TID_BROWSER_SHORTCUTS_TRIGGER = "browser-shortcuts-trigger";
export const TID_BROWSER_SHORTCUT_ITEM = "browser-shortcut-item";
export const TID_BROWSER_SHORTCUT_ADD_BUTTON = "browser-shortcut-add-button";
export const TID_BROWSER_SHORTCUT_FILTER_INPUT = "browser-shortcut-filter-input";

export const DEFAULT_BROWSER_SHORTCUTS: readonly BrowserShortcut[] = [
  {
    id: "builtin-localhost-3000",
    title: "Local Dev Server (3000)",
    url: "http://localhost:3000",
    description: "Standard local development web server",
    category: "Development",
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "builtin-localhost-5173",
    title: "Vite Dev Server (5173)",
    url: "http://localhost:5173",
    description: "Default Vite development server",
    category: "Development",
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "builtin-localhost-8080",
    title: "Alternative Local Server (8080)",
    url: "http://localhost:8080",
    description: "Alternative local web service or backend port",
    category: "Development",
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
  {
    id: "builtin-orvlet-docs",
    title: "Orvlet Project & Docs",
    url: "https://github.com/PhilipJohnBasile/orvlet",
    description: "Orvlet repository specifications and documentation",
    category: "Documentation",
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
  },
];

export function normalizeShortcutUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return "";
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("localhost") || trimmed.startsWith("127.0.0.1")) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

export function isValidBrowserShortcut(item: unknown): item is BrowserShortcut {
  if (!item || typeof item !== "object") return false;
  const candidate = item as Partial<BrowserShortcut>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.title === "string" &&
    candidate.title.trim().length > 0 &&
    typeof candidate.url === "string" &&
    candidate.url.trim().length > 0 &&
    (candidate.description === undefined || typeof candidate.description === "string") &&
    (candidate.category === undefined || typeof candidate.category === "string") &&
    (candidate.icon === undefined || typeof candidate.icon === "string") &&
    typeof candidate.createdAt === "string" &&
    typeof candidate.updatedAt === "string"
  );
}

export function createBrowserShortcut(
  input: BrowserShortcutInput,
  idGenerator?: () => string,
): BrowserShortcut {
  const title = input.title.trim();
  if (!title) {
    throw new Error("Browser shortcut title cannot be empty");
  }
  const url = normalizeShortcutUrl(input.url);
  if (!url) {
    throw new Error("Browser shortcut URL cannot be empty");
  }

  const now = new Date().toISOString();
  const id = idGenerator ? idGenerator() : `shortcut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  return {
    id,
    title,
    url,
    description: input.description?.trim() || undefined,
    category: input.category?.trim() || "General",
    icon: input.icon?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
}

export function filterBrowserShortcuts(
  shortcuts: readonly BrowserShortcut[],
  query?: string,
  category?: string,
): BrowserShortcut[] {
  let result = [...shortcuts];

  if (category && category !== "All") {
    result = result.filter((s) => s.category?.toLowerCase() === category.toLowerCase());
  }

  if (query && query.trim()) {
    const q = query.trim().toLowerCase();
    result = result.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q) ||
        (s.description && s.description.toLowerCase().includes(q)) ||
        (s.category && s.category.toLowerCase().includes(q)),
    );
  }

  return result;
}
