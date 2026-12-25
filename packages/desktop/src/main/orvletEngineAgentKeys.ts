// Orvlet Engine agent keys (specs/agent-launchers.md, "The Orvlet Engine (agent keys)"): Main owns
// the sealed key file. It mints one inference-only key per launched agent, lists and revokes them,
// and builds the hash-only `agentKeysSet` payload for the engine. Fails closed without OS encryption.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ORVLET_AGENT_KEY_PREFIX,
  ORVLET_AGENT_KEYS_MAX,
  isOrvletAgentKey,
  orvletAgentKeysFileSchema,
  type OrvletAgentKeysFile,
  type OrvletAgentKeySummary,
  type OrvletEngineAgentKeysSetParams,
} from "@orvlet/shared/orvlet-engine-agent-keys";

export interface AgentKeyEncryption {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export function generateAgentKey(): string {
  return `${ORVLET_AGENT_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
}

export function hashAgentKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export interface OrvletEngineAgentKeys {
  /** A new key for one target; the plain key is returned once, for the launch or the Set up. */
  mint(input: { targetId: string; label: string }): Promise<{ id: string; key: string }>;
  /** Reuses the target's existing key, or creates it once. */
  ensure(input: { targetId: string; label: string }): Promise<{ id: string; key: string }>;
  list(): Promise<OrvletAgentKeySummary[]>;
  /** Explicit Copy key only. */
  reveal(id: string): Promise<string>;
  revoke(id: string): Promise<boolean>;
  /** Revokes every key associated with one target. */
  revokeTarget(targetId: string): Promise<number>;
  /** The payload Main sends to the engine (hashes only). */
  engineParams(): Promise<OrvletEngineAgentKeysSetParams>;
}

export function createOrvletEngineAgentKeys(options: {
  filePath: string;
  encryption: AgentKeyEncryption;
  now?: () => number;
  /** Called after every change so Main can send `agentKeysSet` to a running engine. */
  onChange?: (params: OrvletEngineAgentKeysSetParams) => void | Promise<void>;
}): OrvletEngineAgentKeys {
  const now = options.now ?? (() => Date.now());
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const read = async (): Promise<OrvletAgentKeysFile> => {
    let text: string;
    try {
      text = await readFile(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, keys: [] };
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const parsed = orvletAgentKeysFileSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error("The agent keys file cannot be read. Remove engine-agent-keys.json to start over.");
    }
    return parsed.data;
  };

  const write = async (file: OrvletAgentKeysFile) => {
    await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
    await chmod(dirname(options.filePath), 0o700).catch(() => undefined);
    const temporary = `${options.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(orvletAgentKeysFileSchema.parse(file), null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, options.filePath);
    } catch (error) {
      // A failed write or rename must not leave sealed keys behind in a stray file.
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const params = (file: OrvletAgentKeysFile): OrvletEngineAgentKeysSetParams => ({
    keys: file.keys.map((record) => ({ id: record.id, sha256: record.sha256 })),
  });

  const create = async (file: OrvletAgentKeysFile, targetId: string, label: string) => {
    if (file.keys.length >= ORVLET_AGENT_KEYS_MAX) {
      throw new Error(`There are already ${ORVLET_AGENT_KEYS_MAX} agent keys; revoke one first.`);
    }
    const key = generateAgentKey();
    const sealedKey = await options.encryption.encrypt(key);
    if ((await options.encryption.decrypt(sealedKey)) !== key) throw new Error("OS credential storage is unavailable.");
    const id = `ak_${randomBytes(8).toString("hex")}`;
    const next: OrvletAgentKeysFile = {
      version: 1,
      keys: [...file.keys, { id, targetId, label: label.trim().slice(0, 80) || targetId, createdAt: now(), sealedKey, sha256: hashAgentKey(key) }],
    };
    await write(next);
    await options.onChange?.(params(next));
    return { id, key };
  };

  const revealFrom = async (file: OrvletAgentKeysFile, id: string): Promise<string> => {
    const record = file.keys.find((entry) => entry.id === id);
    if (!record) throw new Error("This agent key was revoked.");
    const key = await options.encryption.decrypt(record.sealedKey);
    if (!isOrvletAgentKey(key) || hashAgentKey(key) !== record.sha256) {
      throw new Error("The agent key could not be read.");
    }
    return key;
  };

  return {
    mint: ({ targetId, label }) => serialized(async () => create(await read(), targetId, label)),
    ensure: ({ targetId, label }) =>
      serialized(async () => {
        const file = await read();
        const existing = file.keys.find((entry) => entry.targetId === targetId);
        if (existing) return { id: existing.id, key: await revealFrom(file, existing.id) };
        return create(file, targetId, label);
      }),
    list: async () =>
      (await read()).keys.map(({ id, targetId, label, createdAt }) => ({ id, targetId, label, createdAt })),
    reveal: async (id) => revealFrom(await read(), id),
    revoke: (id) =>
      serialized(async () => {
        const file = await read();
        const keys = file.keys.filter((entry) => entry.id !== id);
        if (keys.length === file.keys.length) return false;
        const next: OrvletAgentKeysFile = { version: 1, keys };
        await write(next);
        await options.onChange?.(params(next));
        return true;
      }),
    revokeTarget: (targetId) =>
      serialized(async () => {
        const file = await read();
        const keys = file.keys.filter((entry) => entry.targetId !== targetId);
        const revokedCount = file.keys.length - keys.length;
        if (revokedCount === 0) return 0;
        const next: OrvletAgentKeysFile = { version: 1, keys };
        await write(next);
        await options.onChange?.(params(next));
        return revokedCount;
      }),
    engineParams: async () => params(await read()),
  };
}
