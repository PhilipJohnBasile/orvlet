// The `secrets.request` bridge method (row 3127, Wave 1E; specs/agent-secret-requests.md), split from
// mcp-bridge.ts for file size. An external agent asks for one or more secrets; the window shows a
// private masked card (or handles pasted-value handoff without a redundant card) and stores the
// answer through its own Host. Only the reference, file path(s) or plain note comes back — user-typed
// or resolved values never cross the bridge. Pure browser-safe schemas live in secret-request-schema.ts
// so node:crypto from pasted-secrets.ts never reaches the renderer.
import { z } from "zod";
import {
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_PLACEHOLDER_MAX,
  SECRET_REQUEST_REASON_MAX,
  SECRET_REQUEST_VALUE_MAX,
  secretRequestFieldsSchema,
  secretRequestStoreResponseSchema,
  secretRequestUrlSchema,
  validateSecretRequestOptions,
} from "./secret-request-schema.js";

export const mcpBridgeSecretsRequestParamsSchema = z
  .object({
    workspace: z.string().trim().min(1).max(4096),
    label: z.string().trim().min(1).max(SECRET_REQUEST_LABEL_MAX),
    reason: z.string().trim().min(1).max(SECRET_REQUEST_REASON_MAX),
    delivery: z.enum(["reference", "file"]).default("reference"),
    fields: secretRequestFieldsSchema.optional(),
    url: secretRequestUrlSchema.optional(),
    placeholder: z.string().trim().min(1).max(SECRET_REQUEST_PLACEHOLDER_MAX).optional(),
    value: z.string().min(1).max(SECRET_REQUEST_VALUE_MAX).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    validateSecretRequestOptions(input, ctx);
  });
export type McpBridgeSecretsRequestParams = z.infer<typeof mcpBridgeSecretsRequestParamsSchema>;

/**
 * Exactly what the Host's store returned. A decline, a cancel or a timeout is `{ ok: false, note }`;
 * the user's value is never part of any outcome here. Each arm is `.strict()`, so a value can never
 * ride along on any of them.
 */
export const mcpBridgeSecretsRequestResultSchema = secretRequestStoreResponseSchema;
export type McpBridgeSecretsRequestResult = z.infer<typeof mcpBridgeSecretsRequestResultSchema>;
