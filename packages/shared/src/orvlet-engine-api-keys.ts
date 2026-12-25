/**
 * Named API keys for the Orvlet Engine (specs/orvlet-engine-api-keys.md): the shapes Main, the Host
 * and Settings exchange. A key's text appears only in `createdApiKey`, the one answer to Create;
 * nothing stores it, and no other shape here can carry it.
 */
import { z } from "zod";
import { apiToolWorkspaceSchema } from "./engine-api-tools.js";

/**
 * `mcp`: MCP tools of the key's project through the API (specs/engine-api-mcp-tools.md). `media`:
 * videos made by the key's project's media jobs on the engine port (specs/local-video-endpoint.md).
 */
export const ORVLET_ENGINE_API_KEY_SCOPES = ["inference", "models:read", "mcp", "media"] as const;
export const orvletEngineApiKeyScopeSchema = z.enum(ORVLET_ENGINE_API_KEY_SCOPES);
export type OrvletEngineApiKeyScope = z.infer<typeof orvletEngineApiKeyScopeSchema>;

/** The port offered first when the user turns on a fixed port. */
export const ORVLET_ENGINE_API_KEYS_DEFAULT_PORT = 47_840;
export const ORVLET_ENGINE_API_KEYS_MAX = 64;

export const orvletEngineNamedKeyIdSchema = z.string().regex(/^uk_[0-9a-f]{16}$/u);
/** `orvlet-key-<16 hex id>-<64 hex>`: 256 random bits after the id. */
export const orvletEngineNamedKeySchema = z.string().regex(/^orvlet-key-[0-9a-f]{16}-[0-9a-f]{64}$/u);

const port = z.number().int().min(1024).max(65_535);
const milliseconds = z.number().int().nonnegative();

export const orvletEngineApiKeysPortSchema = z.object({ fixed: z.boolean(), port }).strict();
export type OrvletEngineApiKeysPort = z.infer<typeof orvletEngineApiKeysPortSchema>;

/** One key as Settings lists it: never its text or hash. */
export const orvletEngineNamedKeyViewSchema = z
  .object({
    id: orvletEngineNamedKeyIdSchema,
    name: z.string().min(1).max(64),
    prefix: z.string().regex(/^orvlet-key-[0-9a-f]{16}$/u),
    scopes: z.array(orvletEngineApiKeyScopeSchema).min(1).max(4),
    createdAt: milliseconds,
    expiresAt: milliseconds.optional(),
    lastUsedAt: milliseconds.optional(),
    expired: z.boolean(),
    /** The project whose MCP servers (`mcp`) and media jobs (`media`) the key may use. */
    workspace: apiToolWorkspaceSchema.optional(),
    /** "Allow for this key" rules, as `server / tool`. */
    toolRules: z.array(z.string().max(700)).max(256),
    toolsBlocked: z.boolean(),
    /** The project's allow rules may run tools for this key without asking. */
    useProjectRules: z.boolean(),
  })
  .strict();
export type OrvletEngineNamedKeyView = z.infer<typeof orvletEngineNamedKeyViewSchema>;

/** The engine's answer to `apiKeysSet` / `apiKeysStatus` (and the agent-key methods). */
export const orvletEngineApiKeysStatusSchema = z
  .object({
    supported: z.boolean(),
    // The engine (Swift Codable) omits `gateway` while no key is set and the gateway is stopped;
    // absent and null both mean "not running". Requiring the field made every key set that left no
    // key (the last revoke, a fixed port saved before the first key) unreadable after the engine
    // had already applied it.
    gateway: z
      .object({ port, requestedPort: port.nullish(), fallback: z.boolean() })
      .strict()
      .nullish()
      .transform((value) => value ?? null),
    keys: z.number().int().nonnegative(),
    apiKeys: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletEngineApiKeysStatus = z.infer<typeof orvletEngineApiKeysStatusSchema>;

/** Settings → Local models → Engine → API keys. `gateway` is null while the engine or its gateway is not running. */
export const orvletEngineApiKeysViewSchema = z
  .object({
    keys: z.array(orvletEngineNamedKeyViewSchema).max(ORVLET_ENGINE_API_KEYS_MAX),
    port: orvletEngineApiKeysPortSchema,
    gateway: z.object({ port, fallback: z.boolean() }).strict().nullable(),
    /** Why the key listener is not running (a busy fixed port), when it failed. */
    gatewayError: z.string().max(1_024).optional(),
  })
  .strict();
export type OrvletEngineApiKeysView = z.infer<typeof orvletEngineApiKeysViewSchema>;

export const orvletEngineApiKeyCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    scopes: z.array(orvletEngineApiKeyScopeSchema).min(1).max(4),
    expiresInDays: z.number().int().min(1).max(365).optional(),
    workspace: apiToolWorkspaceSchema.optional(),
    useProjectRules: z.boolean().optional(),
  })
  .strict();
export type OrvletEngineApiKeyCreate = z.infer<typeof orvletEngineApiKeyCreateSchema>;
