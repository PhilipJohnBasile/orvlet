// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Renderer-side resolver and focused-local-file signal for macOS window document proxy sync
// (`IPlatformService.setRepresentedFilename`, specs/desktop-windows.md).
import { useSyncExternalStore } from "react";
import { isWorkspaceTab, type WindowTabState, type WorkspaceTabState } from "@/store/tabStore.js";

export interface FocusedLocalFileEntry {
  readonly workspaceKey: string;
  readonly path: string;
}

let activeEntry: FocusedLocalFileEntry | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Registers the currently visible local preview/editor file. Unregistering an older entry never clears a newer one. */
export function registerFocusedLocalFile(next: FocusedLocalFileEntry): () => void {
  activeEntry = next;
  emit();
  return () => {
    if (activeEntry === next) {
      activeEntry = null;
      emit();
    }
  };
}

export function getFocusedLocalFile(): FocusedLocalFileEntry | null {
  return activeEntry;
}

export function useFocusedLocalFile(): FocusedLocalFileEntry | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getFocusedLocalFile,
    () => null,
  );
}

/** True when a workspace tab represents a remote (SSH/Docker/WSL/remote identity) session. */
export function isRemoteWorkspaceTab(tab: WorkspaceTabState): boolean {
  const identity = tab.workspaceIdentity?.trim();
  return Boolean(
    tab.remoteSessionId ||
      tab.remoteTarget ||
      (identity && identity !== tab.workspacePath),
  );
}

function hasPathTraversalSegment(value: string): boolean {
  return value.split(/[\\/]+/u).includes("..");
}

function isUriSchemePath(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value);
}

/** Resolves a local file path (absolute or relative to the local workspace root), or null when unsafe/non-local. */
export function resolveLocalFileAgainstWorkspace(
  workspacePath: string,
  filePath: string | null | undefined,
): string | null {
  if (!filePath || filePath.trim().length === 0 || filePath.includes("\0")) return null;
  if (isUriSchemePath(filePath) || hasPathTraversalSegment(filePath)) return null;
  if (filePath.startsWith("/")) return filePath;
  if (!workspacePath.startsWith("/") || workspacePath.includes("\0")) return null;
  const trimmedRoot = workspacePath.replace(/\/+$/u, "");
  const trimmedRel = filePath.replace(/^\.\/+/u, "").replace(/^\/+/u, "");
  if (!trimmedRel) return null;
  return `${trimmedRoot}/${trimmedRel}`;
}

/**
 * Resolves the local file or local project root that should back the macOS window document proxy.
 * Returns `null` for remote workspaces, temporary contexts, Settings, unavailable directories,
 * "No project" conversation workspaces without a focused local file, or when no tab is open.
 */
export function resolveRepresentedLocalPath(input: {
  activeTab: WindowTabState | null | undefined;
  isTemporaryContext: boolean;
  focusedLocalFile?: FocusedLocalFileEntry | null;
}): string | null {
  const { activeTab, isTemporaryContext, focusedLocalFile } = input;
  if (!activeTab || !isWorkspaceTab(activeTab)) return null;
  if (isRemoteWorkspaceTab(activeTab)) return null;
  if (activeTab.availability === "unavailable-local-directory") return null;
  if (isTemporaryContext) return null;

  const workspacePath = activeTab.workspacePath;
  if (!workspacePath || workspacePath.includes("\0") || !workspacePath.startsWith("/")) {
    return null;
  }

  const workspaceKey = activeTab.workspaceIdentity?.trim() || workspacePath;
  if (focusedLocalFile && focusedLocalFile.workspaceKey === workspaceKey) {
    const resolvedFile = resolveLocalFileAgainstWorkspace(workspacePath, focusedLocalFile.path);
    if (resolvedFile) return resolvedFile;
  }

  if (activeTab.workspacePurpose === "conversation") {
    return null;
  }

  return workspacePath;
}
