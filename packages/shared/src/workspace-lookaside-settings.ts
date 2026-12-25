// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";
import { isWorkspaceLookasideGrant, type WorkspaceLookasideGrant } from "./workspace-lookaside-grant.js";
export { isApprovedLookasideText } from "./workspace-lookaside-grant.js";
export type { WorkspaceLookasideGrant } from "./workspace-lookaside-grant.js";
export const workspaceLookasideGrantSchema = z.custom<WorkspaceLookasideGrant>(isWorkspaceLookasideGrant, "Invalid workspace lookaside approval.");
export const workspaceLookasideSettingsSchema = z.record(z.string().min(1).max(4096), workspaceLookasideGrantSchema)
  .refine((grants) => Object.keys(grants).length <= 32, "At most 32 workspace lookaside grants are supported.");
export type WorkspaceLookasideSettings = z.infer<typeof workspaceLookasideSettingsSchema>;
