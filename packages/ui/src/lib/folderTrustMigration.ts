// Existing projects are trusted once when a host's folder trust file is first created
// (specs/tool-approvals.md, "Folder trust"). The keys come from the first settings snapshot of this
// window, taken before the user opens anything new.
import type { AppSettings } from "@orvlet/shared";
import { folderTrustKey } from "@orvlet/shared/folder-trust";

let startupProjectKeys: string[] | null = null;

export function collectExistingProjectKeys(settings: AppSettings | null): string[] {
  if (!settings) return [];
  const keys = new Set<string>();
  for (const entry of settings.lastWorkspaceSession ?? []) {
    if (entry.kind === "local") {
      if (entry.workspacePurpose === "conversation") continue;
      const key = folderTrustKey({ workspacePath: entry.workspacePath });
      if (key) keys.add(key);
    } else {
      // A remote workspace is keyed by its identity; a bare path is never a remote identity.
      const key = entry.workspaceIdentity?.trim();
      if (key) keys.add(key);
    }
  }
  for (const path of settings.recentProjects ?? []) {
    const key = folderTrustKey({ workspacePath: path });
    if (key) keys.add(key);
  }
  return [...keys].slice(0, 500);
}

/** Records the startup keys once per window (the first settings snapshot wins). */
export function captureStartupProjectKeys(settings: AppSettings | null): void {
  if (startupProjectKeys !== null || !settings) return;
  startupProjectKeys = collectExistingProjectKeys(settings);
}

export function getStartupProjectKeys(): string[] | null {
  return startupProjectKeys;
}

/** Test seam. */
export function resetStartupProjectKeysForTest(): void {
  startupProjectKeys = null;
}
