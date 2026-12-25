/**
 * Trust store file schema has drowned `@orvlet/shared/workspace-hook-trust-store-file`
 * As a single authority ( services The layer cannot depend apps below contracts,
 * It is necessary to write a local examination, which leads UI and runtime The conclusion of the same damage document is divided).
 *
 * here re-export preserve contracts There is import The Road ( adapters/bootstrap/core and then)
 * not changed; shared and contracts Divided zod4 / zod3 For example, the re-export not to be
 * contracts The internal zod3 schema The combination is referred.
 */
export {
  WORKSPACE_HOOK_TRUST_STORE_SCHEMA_VERSION,
  workspaceHookTrustRecordSchema,
  workspaceHookTrustStoreFileSchema,
} from "@orvlet/shared/workspace-hook-trust-store-file";
export type {
  WorkspaceHookTrustRecord,
  WorkspaceHookTrustStoreFile,
} from "@orvlet/shared/workspace-hook-trust-store-file";

import { z } from "zod";

const nonEmptyStringSchema = z.string().trim().min(1);

export const workspaceHookPolicySchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("deny"),
      reason: nonEmptyStringSchema,
      policyRevision: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal("user_decides"),
      policyRevision: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      mode: z.literal("allow_trusted_only"),
      reason: nonEmptyStringSchema.optional(),
      policyRevision: nonEmptyStringSchema,
    })
    .strict(),
]);
export type WorkspaceHookPolicy = z.infer<typeof workspaceHookPolicySchema>;
