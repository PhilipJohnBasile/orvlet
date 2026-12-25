// Named API keys for the Orvlet Engine (specs/orvlet-engine-api-keys.md). Main owns the file (hashes
// only, mode 0600) and the table it sends the engine; the engine owns the key gateway. A key's text
// exists only in the answer to Create: nothing here stores, logs or returns it again.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  ORVLET_ENGINE_API_KEYS_DEFAULT_PORT,
  ORVLET_ENGINE_API_KEYS_MAX,
  orvletEngineApiKeyCreateSchema,
  orvletEngineApiKeyScopeSchema,
  orvletEngineApiKeysPortSchema,
  orvletEngineApiKeysStatusSchema,
  orvletEngineNamedKeyIdSchema,
  type OrvletEngineApiKeysStatus,
  type OrvletEngineApiKeysView,
} from "@orvlet/shared/orvlet-engine-api-keys";
import { apiToolWorkspaceSchema, type ApiToolWorkspace } from "@orvlet/shared/engine-api-tools";

/** The part of the engine supervisor the key store uses; it answers undefined when no engine runs. */
export interface ApiKeysEngine {
  apiKeys(method: "apiKeysSet" | "apiKeysStatus", params?: Record<string, unknown>): Promise<unknown>;
}

export interface OrvletEngineApiKeys {
  view(): Promise<OrvletEngineApiKeysView>;
  /** Creates a key; its text is in `key`, once. */
  create(request: unknown): Promise<{ view: OrvletEngineApiKeysView; key: string }>;
  revoke(id: unknown): Promise<OrvletEngineApiKeysView>;
  setPort(request: unknown): Promise<OrvletEngineApiKeysView>;
  /** Sends the table to a running engine (after every start or reattach). */
  push(): Promise<void>;
  /** The engine saw this key used: `lastUsedAt`, written at most once a minute per key. */
  markUsed(id: string): Promise<void>;
  /**
   * MCP tools through the API (specs/engine-api-mcp-tools.md): a set, unexpired key with the `mcp`
   * scope and a bound project, or null.
   */
  toolAccess(id: string): Promise<ApiToolAccess | null>;
  /** Videos on the engine port (row 1630): a set, unexpired key with `media` and a bound project, or null. */
  mediaAccess(id: string): Promise<{ name: string; workspace: ApiToolWorkspace } | null>;
  /** "Allow for this key" for one server and tool, for what the server offers now (`fingerprint`). */
  rememberToolRule(id: string, server: string, tool: string, fingerprint: string): Promise<void>;
  /** The server no longer offers what a rule was made for: the rule goes. */
  dropToolRule(id: string, server: string, tool: string): Promise<void>;
  /** "Block this key's tools": every later tool call of the key is refused. */
  blockTools(id: string): Promise<void>;
  /** Settings: clears the key's tool rules and unblocks it. */
  resetTools(id: unknown): Promise<OrvletEngineApiKeysView>;
}

export interface ApiToolAccess {
  name: string;
  workspace: ApiToolWorkspace;
  blocked: boolean;
  /** The key opted in to the project's allow rules running tools without asking. */
  useProjectRules: boolean;
  /** The "Allow for this key" rule for this server and tool, with the fingerprint it was made for. */
  allowRule(server: string, tool: string): { fingerprint: string } | null;
}

const toolRuleSchema = z
  .object({ server: z.string().min(1).max(128), tool: z.string().min(1).max(512), fingerprint: z.string().regex(/^[0-9a-f]{64}$/u) })
  .strict();
type ToolRule = z.infer<typeof toolRuleSchema>;

/** One "Allow for this key" rule as stored and listed. */
export function toolRuleText(server: string, tool: string): string {
  return `${server} / ${tool}`;
}

const recordSchema = z
  .object({
    id: orvletEngineNamedKeyIdSchema,
    name: z.string().min(1).max(64),
    prefix: z.string().regex(/^orvlet-key-[0-9a-f]{16}$/u),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    scopes: z.array(orvletEngineApiKeyScopeSchema).min(1).max(4),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().optional(),
    lastUsedAt: z.number().int().nonnegative().optional(),
    workspace: apiToolWorkspaceSchema.optional(),
    // Older joined-string rules (never released) are read and dropped.
    toolRules: z.array(z.union([toolRuleSchema, z.string().max(700)])).max(256).optional(),
    toolsBlocked: z.boolean().optional(),
    useProjectRules: z.boolean().optional(),
  })
  .strict();

const fileSchema = z
  .object({
    version: z.literal(1),
    keys: z.array(recordSchema).max(ORVLET_ENGINE_API_KEYS_MAX),
    port: orvletEngineApiKeysPortSchema,
  })
  .strict();
type ApiKeysFile = z.infer<typeof fileSchema>;

const EMPTY: ApiKeysFile = { version: 1, keys: [], port: { fixed: false, port: ORVLET_ENGINE_API_KEYS_DEFAULT_PORT } };
const LAST_USED_WRITE_MS = 60_000;

/** A new key: `orvlet-key-<16 hex id>-<64 hex>` and its record id `uk_<id>`. */
export function generateNamedKey(): { id: string; key: string } {
  const id = randomBytes(8).toString("hex");
  return { id: `uk_${id}`, key: `orvlet-key-${id}-${randomBytes(32).toString("hex")}` };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function createOrvletEngineApiKeys(options: {
  engine: ApiKeysEngine;
  filePath: string;
  now?: () => number;
  logger: { info(message: string): void; warn(message: string): void };
}): OrvletEngineApiKeys {
  const now = options.now ?? Date.now;
  const lastWrites = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const read = async (): Promise<ApiKeysFile> => {
    let text: string;
    try {
      text = await readFile(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(EMPTY);
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const parsed = fileSchema.safeParse(raw);
    // Never reset: a file Orvlet cannot read keeps its keys until the user removes it.
    if (!parsed.success) throw new Error("The API keys file cannot be read. Remove engine-api-keys.json to start over.");
    return parsed.data;
  };

  const write = async (file: ApiKeysFile) => {
    await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
    await chmod(dirname(options.filePath), 0o700).catch(() => undefined);
    const temporary = `${options.filePath}.${process.pid}.${now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(fileSchema.parse(file), null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, options.filePath);
  };

  const expired = (record: ApiKeysFile["keys"][number], at: number) => record.expiresAt !== undefined && record.expiresAt <= at;

  /** The engine's table: unexpired keys, hashes and scopes only, expiry in seconds. */
  const payload = (file: ApiKeysFile) => {
    const at = now();
    return {
      apiKeys: {
        keys: file.keys
          .filter((record) => !expired(record, at))
          .map((record) => ({
            id: record.id,
            sha256: record.sha256,
            // The engine checks `mcp` only to let the request ask; Main decides everything else.
            scopes: record.scopes,
            ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt / 1000 } : {}),
          })),
        ...(file.port.fixed ? { port: file.port.port } : {}),
      },
    };
  };

  /** Why the key listener last failed to start (a busy fixed port); cleared when a set is applied. */
  let gatewayError: string | undefined;
  const rulesOf = (record: { toolRules?: Array<ToolRule | string> }): ToolRule[] =>
    (record.toolRules ?? []).filter((rule): rule is ToolRule => typeof rule !== "string");

  const send = async (file: ApiKeysFile): Promise<OrvletEngineApiKeysStatus | undefined> => {
    let result: unknown;
    try {
      result = await options.engine.apiKeys("apiKeysSet", payload(file));
      gatewayError = undefined;
    } catch (error) {
      gatewayError = (error instanceof Error ? error.message : String(error)).slice(0, 1_024);
      throw error;
    }
    if (result === undefined) return undefined;
    const parsed = orvletEngineApiKeysStatusSchema.safeParse(result);
    if (!parsed.success) throw new Error("The Orvlet Engine returned an API key status Orvlet cannot read.");
    return parsed.data;
  };

  /**
   * Sends a set, then saves it. When the save fails after the engine accepted the set, the engine is
   * put back to the saved set, so the file and the engine never disagree.
   */
  const sendThenWrite = async (previous: ApiKeysFile, next: ApiKeysFile) => {
    const engineStatus = await send(next);
    try {
      await write(next);
    } catch (error) {
      await send(previous).catch(() => undefined);
      throw error;
    }
    return engineStatus;
  };

  const status = async (): Promise<OrvletEngineApiKeysStatus | undefined> => {
    const result = await options.engine.apiKeys("apiKeysStatus");
    if (result === undefined) return undefined;
    const parsed = orvletEngineApiKeysStatusSchema.safeParse(result);
    return parsed.success ? parsed.data : undefined;
  };

  const view = (file: ApiKeysFile, engine: OrvletEngineApiKeysStatus | undefined): OrvletEngineApiKeysView => {
    const at = now();
    return {
      keys: file.keys.map((record) => ({
        id: record.id,
        name: record.name,
        prefix: record.prefix,
        scopes: record.scopes,
        createdAt: record.createdAt,
        ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
        ...(record.lastUsedAt !== undefined ? { lastUsedAt: record.lastUsedAt } : {}),
        expired: expired(record, at),
        ...(record.workspace ? { workspace: record.workspace } : {}),
        toolRules: rulesOf(record).map((rule) => toolRuleText(rule.server, rule.tool)),
        toolsBlocked: record.toolsBlocked === true,
        useProjectRules: record.useProjectRules === true,
      })),
      port: file.port,
      gateway: engine?.gateway ? { port: engine.gateway.port, fallback: engine.gateway.fallback } : null,
      // The last refusal (a busy fixed port) until a change is accepted again.
      ...(gatewayError ? { gatewayError } : {}),
    };
  };

  return {
    view: () => serialized(async () => view(await read(), await status())),
    create: (request) =>
      serialized(async () => {
        const parsed = orvletEngineApiKeyCreateSchema.safeParse(request);
        if (!parsed.success) throw new Error("Name the key (1 to 64 characters) and choose at least one scope.");
        if (parsed.data.scopes.includes("mcp") && !parsed.data.workspace) {
          throw new Error("Choose the project whose MCP servers this key may use.");
        }
        if (parsed.data.scopes.includes("media") && !parsed.data.workspace) {
          throw new Error("Choose the project whose media jobs make this key's videos.");
        }
        const file = await read();
        if (file.keys.length >= ORVLET_ENGINE_API_KEYS_MAX) throw new Error(`At most ${ORVLET_ENGINE_API_KEYS_MAX} API keys. Revoke one first.`);
        const { id, key } = generateNamedKey();
        const createdAt = now();
        const next: ApiKeysFile = {
          ...file,
          keys: [
            ...file.keys,
            {
              id,
              name: parsed.data.name,
              prefix: key.slice(0, "orvlet-key-".length + 16),
              sha256: sha256Hex(key),
              scopes: [...new Set(parsed.data.scopes)],
              createdAt,
              ...(parsed.data.expiresInDays ? { expiresAt: createdAt + parsed.data.expiresInDays * 86_400_000 } : {}),
              ...((parsed.data.scopes.includes("mcp") || parsed.data.scopes.includes("media")) && parsed.data.workspace ? { workspace: parsed.data.workspace } : {}),
              ...(parsed.data.scopes.includes("mcp") && parsed.data.useProjectRules === true ? { useProjectRules: true } : {}),
            },
          ],
        };
        // The engine first: a key it refused (a busy fixed port) is never saved.
        const engineStatus = await sendThenWrite(file, next);
        options.logger.info(`[orvlet-engine] API key ${id} created`);
        return { view: view(next, engineStatus), key };
      }),
    revoke: (id) =>
      serialized(async () => {
        const parsed = orvletEngineNamedKeyIdSchema.safeParse(id);
        if (!parsed.success) throw new Error("Choose a key to revoke.");
        const file = await read();
        const next = { ...file, keys: file.keys.filter((record) => record.id !== parsed.data) };
        await write(next);
        lastWrites.delete(parsed.data);
        options.logger.info(`[orvlet-engine] API key ${parsed.data} revoked`);
        // A running engine stops accepting it at once and cuts off its open streams.
        return view(next, await send(next));
      }),
    setPort: (request) =>
      serialized(async () => {
        const parsed = orvletEngineApiKeysPortSchema.safeParse(request);
        if (!parsed.success) throw new Error("Choose a port from 1024 to 65535.");
        const next = { ...(await read()), port: parsed.data };
        // Saved only once the engine accepted it (or none runs): a refused port keeps the previous
        // setting, and the refusal reaches Settings.
        const current = await read();
        return view(next, await sendThenWrite(current, next));
      }),
    push: () =>
      serialized(async () => {
        try {
          await send(await read());
        } catch (error) {
          options.logger.warn(`[orvlet-engine] API keys were not sent: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    mediaAccess: (id) =>
      serialized(async () => {
        const record = (await read()).keys.find((candidate) => candidate.id === id);
        if (!record || expired(record, now()) || !record.scopes.includes("media") || !record.workspace) return null;
        return { name: record.name, workspace: record.workspace };
      }),
    toolAccess: (id) =>
      serialized(async () => {
        const record = (await read()).keys.find((candidate) => candidate.id === id);
        if (!record || expired(record, now()) || !record.scopes.includes("mcp") || !record.workspace) return null;
        const rules = rulesOf(record);
        return {
          name: record.name,
          workspace: record.workspace,
          blocked: record.toolsBlocked === true,
          useProjectRules: record.useProjectRules === true,
          allowRule: (server: string, tool: string) => {
            const rule = rules.find((candidate) => candidate.server === server && candidate.tool === tool);
            return rule ? { fingerprint: rule.fingerprint } : null;
          },
        };
      }),
    rememberToolRule: (id, server, tool, fingerprint) =>
      serialized(async () => {
        const file = await read();
        await write({
          ...file,
          keys: file.keys.map((record) =>
            record.id === id
              ? {
                  ...record,
                  toolRules: [
                    ...rulesOf(record).filter((rule) => rule.server !== server || rule.tool !== tool),
                    { server, tool, fingerprint },
                  ].slice(-256),
                }
              : record,
          ),
        });
        options.logger.info(`[orvlet-engine] API key ${id} may use ${toolRuleText(server, tool)} without asking`);
      }),
    dropToolRule: (id, server, tool) =>
      serialized(async () => {
        const file = await read();
        await write({
          ...file,
          keys: file.keys.map((record) =>
            record.id === id
              ? { ...record, toolRules: rulesOf(record).filter((rule) => rule.server !== server || rule.tool !== tool) }
              : record,
          ),
        });
        options.logger.info(`[orvlet-engine] API key ${id}: the rule for ${toolRuleText(server, tool)} was dropped (the server changed)`);
      }),
    blockTools: (id) =>
      serialized(async () => {
        const file = await read();
        await write({ ...file, keys: file.keys.map((record) => (record.id === id ? { ...record, toolsBlocked: true } : record)) });
        options.logger.info(`[orvlet-engine] API key ${id} may no longer use tools`);
      }),
    resetTools: (id) =>
      serialized(async () => {
        const parsed = orvletEngineNamedKeyIdSchema.safeParse(id);
        if (!parsed.success) throw new Error("Choose a key.");
        const file = await read();
        const next = {
          ...file,
          keys: file.keys.map((record) => {
            if (record.id !== parsed.data) return record;
            const { toolRules: _rules, toolsBlocked: _blocked, ...rest } = record;
            return rest;
          }),
        };
        await write(next);
        return view(next, await status());
      }),
    markUsed: (id) =>
      serialized(async () => {
        const at = now();
        const last = lastWrites.get(id);
        if (last !== undefined && at - last < LAST_USED_WRITE_MS) return;
        const file = await read();
        if (!file.keys.some((record) => record.id === id)) return;
        lastWrites.set(id, at);
        await write({ ...file, keys: file.keys.map((record) => (record.id === id ? { ...record, lastUsedAt: at } : record)) });
      }),
  };
}
