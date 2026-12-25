import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// AgentData (specs/agent-data.md): a custom agent's own private key-value database.

export const AGENT_DATA_TOOL_NAME = "AgentData";
export const AGENT_DATA_MAX_KEY_LENGTH = 200;
export const AGENT_DATA_MAX_VALUE_BYTES = 64 * 1024;
export const AGENT_DATA_MAX_ENTRIES = 10_000;
/** Serialized values of one agent in all. */
export const AGENT_DATA_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const AGENT_DATA_DEFAULT_LIST_LIMIT = 50;
export const AGENT_DATA_MAX_LIST_LIMIT = 200;

// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export const AgentDataKeySchema = z
  .string()
  .min(1)
  .max(AGENT_DATA_MAX_KEY_LENGTH)
  .refine((key) => !CONTROL_CHARACTERS.test(key), "Keys cannot contain control characters.");

export const AgentDataInputSchema = z
  .object({
    action: z
      .enum(["get", "set", "delete", "list"])
      .describe("get, set or delete one key, or list your keys."),
    key: AgentDataKeySchema.optional().describe("The key (get, set, delete)."),
    value: z.unknown().optional().describe("Any JSON value to store (set only)."),
    prefix: z.string().max(AGENT_DATA_MAX_KEY_LENGTH).optional().describe("Only keys starting with this (list)."),
    limit: contractInteger().min(1).max(AGENT_DATA_MAX_LIST_LIMIT).optional().describe("At most this many keys (list, default 50)."),
  })
  .strict();
export type AgentDataInput = z.infer<typeof AgentDataInputSchema>;
export const AgentDataInputJsonSchema = lazyToolJsonSchema(AgentDataInputSchema);

export const AgentDataToolOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    text: z.string(),
  })
  .strict();
export type AgentDataToolOutput = z.infer<typeof AgentDataToolOutputSchema>;
export const AgentDataToolOutputJsonSchema = lazyToolJsonSchema(AgentDataToolOutputSchema);

export interface AgentDataEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

/** A store call's options: the tool call's cancellation (specs/agent-data.md). */
export interface AgentDataCallOptions {
  readonly signal?: AbortSignal;
}

/** The store of every agent's private database; the runtime binds the agent key. */
export interface AgentDataStorePort {
  get(agentKey: string, key: string, options?: AgentDataCallOptions): Promise<AgentDataEntry | undefined>;
  /** Refuses (throws) when a limit would be exceeded. */
  set(agentKey: string, key: string, value: unknown, options?: AgentDataCallOptions): Promise<AgentDataEntry>;
  delete(agentKey: string, key: string, options?: AgentDataCallOptions): Promise<boolean>;
  list(
    agentKey: string,
    options: { prefix?: string; limit: number; signal?: AbortSignal },
  ): Promise<{ entries: Array<{ key: string; updatedAt: number }>; total: number }>;
  /** Closes one agent's open handle at once (a cancelled call); the next call opens it again. */
  interruptAgent?(agentKey: string): void;
  close?(): void;
}

/** The store bound to one agent's key; what a tool handler receives. */
export interface AgentDataPort {
  readonly agentKey: string;
  get(key: string, options?: AgentDataCallOptions): Promise<AgentDataEntry | undefined>;
  set(key: string, value: unknown, options?: AgentDataCallOptions): Promise<AgentDataEntry>;
  delete(key: string, options?: AgentDataCallOptions): Promise<boolean>;
  list(options: { prefix?: string; limit: number; signal?: AbortSignal }): Promise<{
    entries: Array<{ key: string; updatedAt: number }>;
    total: number;
  }>;
  /** Interrupts this agent's database handle (the store's `interruptAgent`). */
  interrupt(): void;
}

/** Binds the store to one agent; every call carries its signal through to the store. */
export function bindAgentDataPort(store: AgentDataStorePort, agentKey: string): AgentDataPort {
  return {
    agentKey,
    get: (key, options) => store.get(agentKey, key, options),
    set: (key, value, options) => store.set(agentKey, key, value, options),
    delete: (key, options) => store.delete(agentKey, key, options),
    list: (options) => store.list(agentKey, options),
    interrupt: () => store.interruptAgent?.(agentKey),
  };
}
