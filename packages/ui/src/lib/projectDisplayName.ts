// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Custom project display names (specs/sidebar-organization.md, row 2239): a user-chosen name
// shown instead of the folder name. Stored in user settings (`projectDisplayNames`) keyed by
// project identity, so every window shows the same name; identity itself never changes.

export type ProjectDisplayNames = Readonly<Record<string, string>>;

export interface ProjectNameSource {
  workspaceIdentity?: string;
  workspacePath: string;
}

/** The settings key for a project: its identity when it has one, else its path. */
export function projectDisplayNameKey(source: ProjectNameSource): string {
  return source.workspaceIdentity?.trim() || source.workspacePath;
}

/** The custom name for a project, or `folderLabel` when none is set. */
export function resolveProjectDisplayName(
  names: ProjectDisplayNames | undefined,
  source: ProjectNameSource,
  folderLabel: string,
): string {
  const custom = names?.[projectDisplayNameKey(source)]?.trim();
  return custom ? custom : folderLabel;
}

/**
 * The next display-names record after renaming one project. The name is trimmed; an empty name
 * (or the folder name itself) clears the entry, restoring the folder name.
 */
export function withProjectDisplayName(
  names: ProjectDisplayNames | undefined,
  source: ProjectNameSource,
  name: string,
  folderLabel: string,
): Record<string, string> {
  const key = projectDisplayNameKey(source);
  const trimmed = name.trim();
  const next: Record<string, string> = { ...names };
  if (trimmed.length === 0 || trimmed === folderLabel.trim()) delete next[key];
  else next[key] = trimmed;
  return next;
}
