// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isWorkspaceLookasideGrant, type WorkspaceLookasideGrant } from "../workspace-lookaside-grant.js";

/** Reads only the existing Local Host private settings owner; project configuration is never consulted. */
export async function readWorkspaceLookasideGrant(input: {
  settingsFile: string; workspacePath: string; workspaceIdentity: string; remote?: boolean;
}): Promise<WorkspaceLookasideGrant | undefined> {
  if (input.remote || input.workspaceIdentity.startsWith("remote:") || !isAbsolute(input.workspacePath)) return undefined;
  try {
    const file = await open(input.settingsFile, "r");
    try {
      if ((await file.stat()).size > 20 * 1024 * 1024) return undefined;
      const document = JSON.parse(await file.readFile("utf8"));
      const grant: unknown = document?.workspaceLookaside?.[input.workspaceIdentity];
      if (!isWorkspaceLookasideGrant(grant) || !grant.enabled || !grant.consentEpoch.trim() || grant.workspacePath !== input.workspacePath) return undefined;
      return grant;
    } finally { await file.close(); }
  } catch { return undefined; }
}
