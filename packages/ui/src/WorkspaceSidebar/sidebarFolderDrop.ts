// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// OS folder drag-and-drop extraction and directory validation for WorkspaceSidebar
// (specs/composer-and-thread-ergonomics.md).

import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";

export interface FolderDropDataTransferLike {
  types?: readonly string[] | DOMStringList;
  files?: ArrayLike<File & { path?: string }>;
  getData?: (format: string) => string;
}

export interface DroppedFolderResolution {
  folders: string[];
  rejectedCount: number;
  firstRejectedReason?: string;
}

function hasTransferType(
  types: readonly string[] | DOMStringList | undefined,
  target: string,
): boolean {
  if (!types) return false;
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === target) return true;
  }
  return false;
}

/** True only for OS file/folder drops, explicitly ignoring internal Orvlet workspace file drags. */
export function isExternalFolderDropDragEvent(
  dataTransfer: FolderDropDataTransferLike | null | undefined,
): boolean {
  if (!dataTransfer) return false;
  if (hasTransferType(dataTransfer.types, WORKSPACE_FILE_DRAG_MIME)) return false;
  if (hasTransferType(dataTransfer.types, "Files")) return true;
  if (hasTransferType(dataTransfer.types, "text/uri-list")) return true;
  return (dataTransfer.files?.length ?? 0) > 0;
}

function decodeFileUriToPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  if (parsed.hostname && parsed.hostname !== "localhost") return null;
  try {
    const decoded = decodeURIComponent(parsed.pathname);
    // Strip leading slash before Windows drive letter (e.g. /C:/foo -> C:/foo).
    return /^\/[A-Za-z]:\//u.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

export function extractDroppedLocalPaths(
  dataTransfer: FolderDropDataTransferLike | null | undefined,
  getPathForFile?: (file: unknown) => string | null,
): string[] {
  if (!dataTransfer) return [];
  if (hasTransferType(dataTransfer.types, WORKSPACE_FILE_DRAG_MIME)) return [];

  const seen = new Set<string>();
  const paths: string[] = [];
  const pushUnique = (candidate: string | null | undefined) => {
    const cleaned = candidate?.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    paths.push(cleaned);
  };

  const files = dataTransfer.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) continue;
      const resolved = getPathForFile?.(file) ?? (typeof file.path === "string" ? file.path : null);
      pushUnique(resolved);
    }
  }

  if (paths.length === 0 && typeof dataTransfer.getData === "function") {
    const uriList = dataTransfer.getData("text/uri-list");
    if (uriList) {
      for (const line of uriList.split(/\r?\n/u)) {
        pushUnique(decodeFileUriToPath(line));
      }
    }
  }

  return paths;
}

export async function resolveDroppedProjectFolders(options: {
  dataTransfer: FolderDropDataTransferLike | null | undefined;
  getPathForFile?: (file: unknown) => string | null;
  statPath: (path: string) => Promise<{ isDirectory: boolean } | null | undefined>;
}): Promise<DroppedFolderResolution> {
  const candidates = extractDroppedLocalPaths(options.dataTransfer, options.getPathForFile);
  if (candidates.length === 0) {
    return {
      folders: [],
      rejectedCount: 1,
      firstRejectedReason: "Drop a local folder to add it as a project.",
    };
  }

  const folders: string[] = [];
  let rejectedCount = 0;
  let firstRejectedReason: string | undefined;

  for (const path of candidates) {
    try {
      const stat = await options.statPath(path);
      if (stat?.isDirectory) {
        folders.push(path);
      } else {
        rejectedCount += 1;
        firstRejectedReason ??= "Only folders can be dropped onto the sidebar to add a project.";
      }
    } catch {
      rejectedCount += 1;
      firstRejectedReason ??= "Could not read the dropped folder.";
    }
  }

  return {
    folders,
    rejectedCount,
    ...(firstRejectedReason ? { firstRejectedReason } : {}),
  };
}
