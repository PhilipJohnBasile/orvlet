// MCP OAuth credentials kept by the owning Host (specs/mcp-oauth-storage.md): the agent's MCP
// adapter reads and changes its `mcp:oauth:` records through one private request; the Host owns
// the credential file, its lock and the OS-backed encryption.
import { z } from "zod";

/** Every MCP OAuth record key starts with this; the Host refuses any other key. */
export const MCP_OAUTH_CREDENTIAL_KEY_PREFIX = "mcp:oauth:";
export const MCP_OAUTH_CREDENTIAL_MAX_KEYS = 16;
export const MCP_OAUTH_CREDENTIAL_MAX_KEY_CHARS = 256;
export const MCP_OAUTH_CREDENTIAL_MAX_VALUE_CHARS = 64 * 1024;

const keySchema = z
  .string()
  .min(MCP_OAUTH_CREDENTIAL_KEY_PREFIX.length + 1)
  .max(MCP_OAUTH_CREDENTIAL_MAX_KEY_CHARS)
  .refine((key) => key.startsWith(MCP_OAUTH_CREDENTIAL_KEY_PREFIX) && key.trim() === key, {
    message: "Only MCP OAuth credential keys are allowed",
  });
const valueSchema = z.string().min(1).max(MCP_OAUTH_CREDENTIAL_MAX_VALUE_CHARS);
const keyMapSchema = z
  .record(keySchema, valueSchema)
  .refine((map) => Object.keys(map).length <= MCP_OAUTH_CREDENTIAL_MAX_KEYS, { message: "Too many keys" });
const keyListSchema = z.array(keySchema).max(MCP_OAUTH_CREDENTIAL_MAX_KEYS);

/**
 * One request of the agent. `loadMany` reads; `mutate` applies, under the Host's credential file
 * lock and in this order: if `guard` is present and its key does not hold exactly its value,
 * nothing changes; otherwise `set` is written, `delete` is removed, and each `deleteIfEqual` key is
 * removed only when it holds exactly the given value.
 */
export const orvletMcpOAuthCredentialsRequestParamsSchema = z.discriminatedUnion("op", [
  z
    .object({
      requestId: z.string().trim().min(1).max(256),
      op: z.literal("loadMany"),
      keys: keyListSchema.min(1),
    })
    .strict(),
  z
    .object({
      requestId: z.string().trim().min(1).max(256),
      op: z.literal("mutate"),
      guard: z.object({ key: keySchema, value: valueSchema }).strict().optional(),
      set: keyMapSchema.optional(),
      delete: keyListSchema.optional(),
      deleteIfEqual: keyMapSchema.optional(),
    })
    .strict(),
]);
export type OrvletMcpOAuthCredentialsRequestParams = z.infer<
  typeof orvletMcpOAuthCredentialsRequestParamsSchema
>;

export const orvletMcpOAuthCredentialsResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** loadMany: each key's value, null when absent or unreadable by this Host. */
      values: z.record(keySchema, valueSchema.nullable()).optional(),
      /** mutate: false when the guard did not match (nothing changed). */
      guardMatched: z.boolean().optional(),
      /** mutate: which `deleteIfEqual` keys were removed. */
      deleted: z.record(keySchema, z.boolean()).optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().min(1).max(1000) }).strict(),
]);
export type OrvletMcpOAuthCredentialsResponse = z.infer<typeof orvletMcpOAuthCredentialsResponseSchema>;
