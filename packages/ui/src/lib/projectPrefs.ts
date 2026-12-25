// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Project pin, archive and icon (specs/sidebar-organization.md, "Project pin, archive and icon",
// row 3039). Presentation preferences in user settings (`projectPrefs`), keyed like
// `projectDisplayNames` by `workspaceIdentity?.trim() || workspacePath`. Archiving hides a
// project; no task, setting or file is touched. Pure.
import type { ProjectIconSetting, ProjectPrefsEntry } from "@orvlet/shared";

export type ProjectPrefs = Readonly<Record<string, ProjectPrefsEntry>>;

export interface ProjectPrefSource {
  workspaceIdentity?: string | undefined;
  workspacePath: string;
}

/** Monogram palette: names match the task-group colours so the swatches are shared. */
export const PROJECT_MONOGRAM_COLORS = ["gray", "red", "orange", "yellow", "green", "blue", "purple"] as const;
export const PROJECT_EMOJI_CHOICES = ["📁", "🚀", "🧪", "🛠️", "📚", "🎨", "🔒", "🌐", "⭐", "🔥"] as const;

export function projectPrefKey(source: ProjectPrefSource): string {
  return source.workspaceIdentity?.trim() || source.workspacePath;
}

export function getProjectPref(prefs: ProjectPrefs | undefined, key: string): ProjectPrefsEntry {
  return prefs?.[key] ?? {};
}

export function isProjectPinned(prefs: ProjectPrefs | undefined, key: string): boolean {
  return prefs?.[key]?.pinned === true;
}

export function isProjectArchived(prefs: ProjectPrefs | undefined, key: string): boolean {
  return prefs?.[key]?.archived === true;
}

/** The record after changing one project's entry; an entry with nothing set is removed. */
export function withProjectPref(
  prefs: ProjectPrefs | undefined,
  key: string,
  change: Partial<Record<keyof ProjectPrefsEntry, ProjectPrefsEntry[keyof ProjectPrefsEntry] | null>>,
): Record<string, ProjectPrefsEntry> {
  const next: Record<string, ProjectPrefsEntry> = { ...prefs };
  const entry: ProjectPrefsEntry = { ...next[key] };
  if ("pinned" in change) {
    if (change.pinned === true) entry.pinned = true;
    else delete entry.pinned;
  }
  if ("archived" in change) {
    if (change.archived === true) entry.archived = true;
    else delete entry.archived;
  }
  if ("icon" in change) {
    if (change.icon && typeof change.icon === "object") entry.icon = change.icon;
    else delete entry.icon;
  }
  if (Object.keys(entry).length === 0) delete next[key];
  else next[key] = entry;
  return next;
}

/** One or two capital letters from the display name: the initials of its first two words. */
export function deriveMonogramText(displayName: string): string {
  const words = displayName
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.trim())
    .filter((word) => word.length > 0);
  if (words.length === 0) return "?";
  const letters = words.length === 1 ? [...words[0]!].slice(0, 2) : [[...words[0]!][0]!, [...words[1]!][0]!];
  return letters.join("").toUpperCase();
}

const CALM_MONOGRAM_PALETTE = ["blue", "purple", "green", "orange", "gray"] as const;

/** Deterministic calm color token for projects without an explicit user-chosen icon. */
export function deriveDeterministicMonogramColor(
  seed: string,
): (typeof CALM_MONOGRAM_PALETTE)[number] {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return CALM_MONOGRAM_PALETTE[Math.abs(hash) % CALM_MONOGRAM_PALETTE.length]!;
}

/**
 * The icon to draw for a project. A checkout (git worktree) shares its project's icon: pass the
 * parent's key as `groupKey` and it is used when the checkout has no icon of its own.
 */
export function resolveProjectIcon(
  prefs: ProjectPrefs | undefined,
  key: string,
  groupKey?: string | null,
): ProjectIconSetting | null {
  return prefs?.[key]?.icon ?? (groupKey ? (prefs?.[groupKey]?.icon ?? null) : null);
}

/**
 * Pinned projects first, each group in its existing order. Items whose key is archived are left
 * out unless `keepArchived` is set. Used by the sidebar and every project picker.
 */
export function orderProjects<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  prefs: ProjectPrefs | undefined,
  options: { keepArchived?: boolean } = {},
): T[] {
  const visible = options.keepArchived ? [...items] : items.filter((item) => !isProjectArchived(prefs, keyOf(item)));
  return [
    ...visible.filter((item) => isProjectPinned(prefs, keyOf(item))),
    ...visible.filter((item) => !isProjectPinned(prefs, keyOf(item))),
  ];
}

/** Longest edge, in pixels, of a stored image icon. */
export const PROJECT_ICON_IMAGE_EDGE = 64;

export const AUTO_REPO_FAVICON_CANDIDATES: readonly string[] = Object.freeze([
  ...["", "public/", "app/", "src/app/", "static/", "assets/"].flatMap((directory) =>
    ["svg", "png", "ico"].map((extension) => `${directory}favicon.${extension}`),
  ),
  "web/favicon.png",
]);

export function resolveAutoRepoFaviconCandidate(existingRelativePaths: readonly string[]): string | null {
  const existing = new Set(existingRelativePaths);
  return AUTO_REPO_FAVICON_CANDIDATES.find((candidate) => existing.has(candidate)) ?? null;
}
