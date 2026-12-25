// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-workspace provider switch (specs/workspace-provider-switch.md, row 3182): a provider can be
// turned off for one project without changing the global provider settings. Pure parsing,
// resolution and saves; the Host writes `<storage root>/workspace-providers.json`, the model picker
// reads the same file and provider request authentication refuses a disabled provider.

export const WORKSPACE_PROVIDERS_FILE_NAME = "workspace-providers.json";
/** Most project entries kept in the file. */
export const WORKSPACE_PROVIDERS_MAX_PROJECTS = 500;
/** Most disabled providers kept for one project. */
export const WORKSPACE_PROVIDERS_MAX_DISABLED = 200;
const MAX_PROVIDER_ID_CHARS = 120;

export interface WorkspaceProvidersEntry {
  /** Providers turned off for this project. */
  disabledProviders: string[];
}

export interface WorkspaceProvidersFile {
  version: 1;
  /** Keyed by `workspaceIdentity?.trim() || workspacePath`. */
  projects: Record<string, WorkspaceProvidersEntry>;
}

export interface WorkspaceProvidersView {
  path: string;
  file: WorkspaceProvidersFile;
  /** True when the stored file was unreadable and the empty one is shown. */
  invalid: boolean;
  /** `workspaceIdentity?.trim() || workspacePath`, or undefined without a project. */
  projectKey?: string;
  effective: WorkspaceProvidersEntry;
}

export function emptyWorkspaceProvidersFile(): WorkspaceProvidersFile {
  return { version: 1, projects: {} };
}

/** The workspace key used everywhere: identity when present, the folder otherwise. */
export function workspaceProviderKey(input: {
  workspacePath?: string;
  workspaceIdentity?: string;
}): string | undefined {
  const identity = input.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = input.workspacePath?.trim();
  return path || undefined;
}

function cleanProviderId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id && id.length <= MAX_PROVIDER_ID_CHARS ? id : null;
}

/** Keeps only valid provider ids, in first-seen order, without duplicates. */
export function sanitizeDisabledProviders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const id = cleanProviderId(candidate);
    if (id) seen.add(id);
    if (seen.size >= WORKSPACE_PROVIDERS_MAX_DISABLED) break;
  }
  return [...seen];
}

function sanitizeEntry(value: unknown): WorkspaceProvidersEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const disabledProviders = sanitizeDisabledProviders(
    (value as { disabledProviders?: unknown }).disabledProviders,
  );
  return disabledProviders.length > 0 ? { disabledProviders } : null;
}

/** Reads a file's text; unreadable or invalid content yields the empty file and `invalid: true`. */
export function parseWorkspaceProvidersText(text: string | undefined): {
  file: WorkspaceProvidersFile;
  invalid: boolean;
} {
  if (text === undefined) return { file: emptyWorkspaceProvidersFile(), invalid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { file: emptyWorkspaceProvidersFile(), invalid: true };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    return { file: emptyWorkspaceProvidersFile(), invalid: true };
  }
  const projects: Record<string, WorkspaceProvidersEntry> = {};
  const raw = parsed as { projects?: unknown };
  if (raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects)) {
    for (const [key, value] of Object.entries(raw.projects as Record<string, unknown>).slice(
      0,
      WORKSPACE_PROVIDERS_MAX_PROJECTS,
    )) {
      const entry = sanitizeEntry(value);
      if (key.trim() && entry) projects[key] = entry;
    }
  }
  return { file: { version: 1, projects }, invalid: false };
}

/** The providers turned off for one workspace; a missing project means the global settings apply. */
export function resolveWorkspaceProviders(
  file: WorkspaceProvidersFile,
  projectKey: string | undefined,
): WorkspaceProvidersEntry {
  if (!projectKey) return { disabledProviders: [] };
  return file.projects[projectKey] ?? { disabledProviders: [] };
}

export function isProviderDisabledForWorkspace(
  file: WorkspaceProvidersFile,
  projectKey: string | undefined,
  providerId: string,
): boolean {
  return resolveWorkspaceProviders(file, projectKey).disabledProviders.includes(providerId);
}

/**
 * Applies one toggle. Turning the last provider back on clears the project entry, so the project
 * follows the global settings again. An empty key or provider id is refused.
 */
export function setWorkspaceProviderEnabled(
  file: WorkspaceProvidersFile,
  projectKey: string | undefined,
  providerId: string,
  enabled: boolean,
): { ok: true; file: WorkspaceProvidersFile } | { ok: false; message: string } {
  const key = projectKey?.trim();
  if (!key) return { ok: false, message: "Open a local project to change its providers." };
  const id = cleanProviderId(providerId);
  if (!id) return { ok: false, message: "The provider id is not valid." };
  const current = resolveWorkspaceProviders(file, key).disabledProviders;
  const next = enabled
    ? current.filter((candidate) => candidate !== id)
    : sanitizeDisabledProviders([...current, id]);
  const projects = { ...file.projects };
  if (next.length === 0) delete projects[key];
  else projects[key] = { disabledProviders: next };
  return { ok: true, file: { version: 1, projects } };
}

/** Drops one project's overrides; it follows the global settings again. */
export function clearWorkspaceProviders(
  file: WorkspaceProvidersFile,
  projectKey: string | undefined,
): WorkspaceProvidersFile {
  const key = projectKey?.trim();
  if (!key || !(key in file.projects)) return file;
  const projects = { ...file.projects };
  delete projects[key];
  return { version: 1, projects };
}

export function serializeWorkspaceProvidersFile(file: WorkspaceProvidersFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
