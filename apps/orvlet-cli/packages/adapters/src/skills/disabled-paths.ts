// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

function safeRealpathSync(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Skill paths as they are compared: the path as given and, when it is a link, its real path. */
export function expandDisabled(paths: Iterable<string>): Set<string> {
  return new Set(
    Array.from(paths).flatMap((path) => {
      const resolvedPath = resolve(path);
      const canonicalPath = safeRealpathSync(resolvedPath);
      return canonicalPath && canonicalPath !== resolvedPath ? [resolvedPath, canonicalPath] : [resolvedPath];
    }),
  );
}
