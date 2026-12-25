// Memory providers (specs/agent-memory.md, "Providers"). The built-in file store is always the
// source of truth; one command provider the user configured in their own storage folder can be
// added. It is additive: retain and forget are mirrored to it, recall lists its results after the
// file store's. The command runs through the runtime's ExecutionPort (argv, no shell, the
// filtered command environment, a timeout and an output limit).

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  MEMORY_PROVIDER_MAX_RECALLED,
  MemoryProviderAckResponseSchema,
  MemoryProviderConfigSchema,
  MemoryProviderErrorResponseSchema,
  MemoryProviderRecallResponseSchema,
  type ExecutionPort,
  type FileSystemPort,
  type MemoryProviderConfig,
} from "@orvlet/contracts";

import type { MemoryLayer, MemoryRecord } from "./record.js";

export const MEMORY_PROVIDER_CONFIG_FILE_NAME = "memory-provider.json";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 512 * 1024;

export interface RecalledMemory {
  name: string;
  description: string;
  body: string;
  type?: string;
  score?: number;
}

export interface MemoryRecordView {
  name: string;
  description: string;
  type?: string;
  layer: MemoryLayer;
  salience: number;
  body: string;
  updatedAt: string;
}

export interface MemoryProvider {
  readonly id: string;
  recall(input: { query: string; limit: number; workspaceKey: string; signal?: AbortSignal }): Promise<RecalledMemory[]>;
  retain(input: { memory: MemoryRecordView; workspaceKey: string; signal?: AbortSignal }): Promise<void>;
  forget(input: { name: string; workspaceKey: string; signal?: AbortSignal }): Promise<void>;
}

export type CommandMemoryProviderConfig = MemoryProviderConfig;

export class MemoryProviderError extends Error {
  override readonly name = "MemoryProviderError";
}

export type MemoryProviderLoadResult =
  | { status: "none" }
  | { status: "ready"; provider: MemoryProvider; config: CommandMemoryProviderConfig }
  | { status: "invalid"; error: string };

/**
 * Reads `<cliStorageRoot>/memory-provider.json`. Only this user-level file can configure a
 * provider; an invalid file disables the provider and reports why. Without an execution port the
 * configured provider cannot run and is reported as unavailable.
 */
export async function loadMemoryProvider(input: {
  cliStorageRoot: string;
  fileSystem: FileSystemPort;
  executionPort?: ExecutionPort;
}): Promise<MemoryProviderLoadResult> {
  const path = join(input.cliStorageRoot, MEMORY_PROVIDER_CONFIG_FILE_NAME);
  let content: string;
  try {
    content = (await input.fileSystem.readTextFile({ path })).content;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (code === "not_found" || code === "ENOENT") return { status: "none" };
    return { status: "invalid", error: `${MEMORY_PROVIDER_CONFIG_FILE_NAME} could not be read.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return { status: "invalid", error: `${MEMORY_PROVIDER_CONFIG_FILE_NAME} is not valid JSON.` };
  }
  const parsed = MemoryProviderConfigSchema.safeParse(json);
  if (!parsed.success) {
    return {
      status: "invalid",
      error: `${MEMORY_PROVIDER_CONFIG_FILE_NAME} is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`)
        .join("; ")}`,
    };
  }
  if (!input.executionPort) {
    return { status: "invalid", error: `${parsed.data.id} cannot run here: this session cannot start commands.` };
  }
  return {
    status: "ready",
    provider: new CommandMemoryProvider(parsed.data, input.executionPort),
    config: parsed.data,
  };
}

/** The workspace key the provider sees: a hash, never the path or identity itself. */
export function memoryProviderWorkspaceKey(memoryRoot: string): string {
  return createHash("sha256").update(memoryRoot).digest("hex").slice(0, 24);
}

export function toMemoryRecordView(record: MemoryRecord): MemoryRecordView {
  return {
    name: record.name,
    description: record.description,
    ...(record.type ? { type: record.type } : {}),
    layer: record.layer,
    salience: record.salience,
    body: record.body,
    updatedAt: new Date(record.updatedAtMs).toISOString(),
  };
}

export class CommandMemoryProvider implements MemoryProvider {
  readonly id: string;

  constructor(
    private readonly config: CommandMemoryProviderConfig,
    private readonly executionPort: ExecutionPort,
  ) {
    this.id = config.id;
  }

  async recall(input: { query: string; limit: number; workspaceKey: string; signal?: AbortSignal }): Promise<RecalledMemory[]> {
    const response = await this.request(
      {
        version: 1,
        op: "recall",
        query: input.query,
        limit: Math.min(MEMORY_PROVIDER_MAX_RECALLED, input.limit),
        workspace: input.workspaceKey,
      },
      input.signal,
    );
    const parsed = MemoryProviderRecallResponseSchema.safeParse(response);
    if (!parsed.success) throw new MemoryProviderError(`${this.id} returned an invalid recall answer.`);
    return parsed.data.memories.slice(0, input.limit).map((memory) => ({
      name: memory.name,
      description: memory.description,
      body: memory.body,
      ...(memory.type ? { type: memory.type } : {}),
      ...(memory.score !== undefined ? { score: memory.score } : {}),
    }));
  }

  async retain(input: { memory: MemoryRecordView; workspaceKey: string; signal?: AbortSignal }): Promise<void> {
    this.expectAck(
      await this.request({ version: 1, op: "retain", memory: input.memory, workspace: input.workspaceKey }, input.signal),
    );
  }

  async forget(input: { name: string; workspaceKey: string; signal?: AbortSignal }): Promise<void> {
    this.expectAck(
      await this.request({ version: 1, op: "forget", name: input.name, workspace: input.workspaceKey }, input.signal),
    );
  }

  private expectAck(response: unknown): void {
    if (!MemoryProviderAckResponseSchema.safeParse(response).success) {
      throw new MemoryProviderError(`${this.id} returned an invalid answer.`);
    }
  }

  private async request(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const result = await this.executionPort.run(
      {
        command: { mode: "argv", file: this.config.command, args: [...(this.config.args ?? [])] },
        cwd: dirname(this.config.command),
        stdin: `${JSON.stringify(payload)}\n`,
        timeoutMs,
        outputLimit: { maxBufferBytes: MAX_OUTPUT_BYTES, maxInlineBytes: MAX_OUTPUT_BYTES, persistOutput: "none" },
      },
      { signal },
    );
    if (result.status === "timed_out" || result.timedOut) {
      throw new MemoryProviderError(`${this.id} did not answer within ${timeoutMs} ms.`);
    }
    if (result.status === "cancelled" || result.cancelled) throw new MemoryProviderError(`${this.id} was cancelled.`);
    if (result.status === "spawn_error") throw new MemoryProviderError(`${this.id} could not be started.`);
    if (result.stdout.truncated) throw new MemoryProviderError(`${this.id} answered with too much output.`);
    const line = result.stdout.text
      .trim()
      .split("\n")
      .find((candidate) => candidate.trim().startsWith("{"));
    if (!line) {
      throw new MemoryProviderError(`${this.id} exited (code ${result.exitCode ?? "none"}) without an answer.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new MemoryProviderError(`${this.id} answered with invalid JSON.`);
    }
    const failure = MemoryProviderErrorResponseSchema.safeParse(parsed);
    if (failure.success) throw new MemoryProviderError(`${this.id}: ${failure.data.error}`);
    return parsed;
  }
}
