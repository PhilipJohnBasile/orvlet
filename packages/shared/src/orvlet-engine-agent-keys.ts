/**
 * Orvlet Engine agent keys (specs/agent-launchers.md, "The Orvlet Engine (agent keys)"): one
 * inference-only key per launched agent. Pure: format, schemas and the engine control payload.
 */
import { z } from "zod";

export const ORVLET_AGENT_KEY_PREFIX = "orvlet-agent-";
export const ORVLET_AGENT_KEY_PATTERN = /^orvlet-agent-[0-9a-f]{64}$/;
export const ORVLET_AGENT_KEYS_MAX = 32;
export const ORVLET_AGENT_KEYS_FILE_NAME = "engine-agent-keys.json";

export const orvletAgentKeyRecordSchema = z
  .object({
    id: z.string().regex(/^ak_[0-9a-f]{16}$/),
    targetId: z.string().min(1).max(40),
    label: z.string().trim().min(1).max(80),
    createdAt: z.number().int().nonnegative(),
    sealedKey: z.string().min(1).max(4096),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type OrvletAgentKeyRecord = z.infer<typeof orvletAgentKeyRecordSchema>;

export const orvletAgentKeysFileSchema = z
  .object({
    version: z.literal(1),
    keys: z.array(orvletAgentKeyRecordSchema).max(ORVLET_AGENT_KEYS_MAX),
  })
  .strict();
export type OrvletAgentKeysFile = z.infer<typeof orvletAgentKeysFileSchema>;

/** What Settings shows; never the key. */
export interface OrvletAgentKeySummary {
  id: string;
  targetId: string;
  label: string;
  createdAt: number;
}

/** Main → engine control message: hashes only (the engine never learns a raw key). */
export interface OrvletEngineAgentKeysSetParams {
  keys: Array<{ id: string; sha256: string }>;
}

export function isOrvletAgentKey(value: unknown): value is string {
  return typeof value === "string" && ORVLET_AGENT_KEY_PATTERN.test(value);
}
