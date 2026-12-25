// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Node.js binding for Orvlet's in-process inference library, C ABI version 1
// (specs/orvlet-engine-ffi-v153-row1220.md). The native library owns inference and model memory in
// this process; this module starts no helper process, opens no network connection, downloads no
// model and runs no returned tool call.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const native = require("./orvlet_inference_napi.node") as NativeBinding;

/** The C ABI version this binding was written for. */
export const ABI_VERSION = 1;

export interface Configuration {
  modelsDirectory?: string;
  homeDirectory?: string;
  stateDirectory?: string;
  idleUnloadSeconds?: number;
  promptReuse?: boolean;
}

export interface Model {
  id: string;
  name: string;
  format: string;
  kind: string;
  readiness: string;
  capabilities: string[];
}

export type Role = "system" | "user" | "assistant";

export interface Message {
  role: Role;
  content: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parametersJSON?: string;
  strict?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface LogprobAlternative {
  token: string;
  logprob: number;
}

export interface TokenLogprob {
  token: string;
  logprob: number;
  top: LogprobAlternative[];
}

export interface StreamDelta {
  kind: "text" | "reasoning";
  delta: string;
}

export interface CompleteRequest {
  model: string;
  messages: Message[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  seed?: number;
  responseSchema?: string | Record<string, unknown>;
  tools?: ToolDefinition[];
  topLogprobs?: number;
  onDelta?: (delta: StreamDelta) => void;
}

export interface Completion {
  text: string;
  promptTokens: number;
  outputTokens: number;
  finishReason: string;
  reasoning: string | null;
  toolCalls?: ToolCall[];
  logprobs?: TokenLogprob[];
}

/** Aborting the signal cancels the native operation; the promise then rejects with `cancelled`. */
export interface OperationOptions {
  signal?: AbortSignal;
}

export class InferenceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InferenceError";
  }
}

interface NativeOperation {
  operation: bigint;
  result: Promise<string>;
}

interface NativeBinding {
  create(libraryPath: string, abiVersion: number, configurationJson: string): object;
  models(handle: object, refresh: boolean): NativeOperation;
  load(handle: object, model: string): NativeOperation;
  complete(handle: object, requestJson: string): NativeOperation;
  completeStream(handle: object, requestJson: string, onDelta: (deltaJson: string) => void): NativeOperation;
  unload(handle: object): NativeOperation;
  cancel(handle: object, operation: bigint): number;
  close(handle: object): NativeOperation;
  liveHandles(handle: object): bigint;
}

interface Envelope<T> {
  ok: boolean;
  result: T | null;
  error: { code: string; message: string } | null;
}

function decode<T>(json: string): T {
  let response: Envelope<T>;
  try {
    response = JSON.parse(json) as Envelope<T>;
  } catch {
    throw new InferenceError("invalid_response", "The native inference library returned invalid JSON.");
  }
  if (!response.ok) {
    throw new InferenceError(response.error?.code ?? "inference_failed", response.error?.message ?? "The local inference request failed.");
  }
  if (response.result === null) throw new InferenceError("empty_result", "The native inference library returned no result.");
  return response.result;
}

/** One in-process local model runtime. All calls share its native model host and memory gate. */
export class Engine {
  private closing?: Promise<void>;

  private constructor(private readonly handle: object) {}

  /** Loads the native library selected by the caller, checks its ABI version and creates one runtime. */
  static async create(libraryPath: string, configuration: Configuration = {}): Promise<Engine> {
    if (!libraryPath.startsWith("/")) throw new InferenceError("invalid_input", "libraryPath must be an absolute path to the Orvlet inference library.");
    try {
      return new Engine(
        native.create(
          libraryPath,
          ABI_VERSION,
          JSON.stringify({ ...configuration, idleUnloadSeconds: configuration.idleUnloadSeconds ?? 900, promptReuse: configuration.promptReuse ?? true }),
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      try {
        const response = JSON.parse(error.message) as Envelope<never>;
        if (!response.ok && response.error) throw new InferenceError(response.error.code, response.error.message);
      } catch (parseError) {
        if (parseError instanceof InferenceError) throw parseError;
      }
      const code = "code" in error && typeof error.code === "string" ? error.code : "invalid_configuration";
      throw new InferenceError(code, error.message);
    }
  }

  /** How many runtimes in this process have not finished closing. */
  liveHandles(): number {
    return Number(native.liveHandles(this.handle));
  }

  /** Lists models already installed in the caller-selected local stores. */
  models(refresh = false, options: OperationOptions = {}): Promise<Model[]> {
    return this.run(() => native.models(this.handle, refresh), options);
  }

  /** Loads one local model through the runtime's model host and memory admission. */
  load(model: string, options: OperationOptions = {}): Promise<void> {
    return this.run<boolean>(() => native.load(this.handle, model), options).then(() => undefined);
  }

  /** Runs one text completion (streaming when `request.onDelta` is provided) through the in-process model host. */
  complete(request: CompleteRequest, options: OperationOptions = {}): Promise<Completion> {
    if (request.maxTokens !== undefined && (!Number.isInteger(request.maxTokens) || request.maxTokens < 1 || request.maxTokens > 65_536)) {
      return Promise.reject(new InferenceError("invalid_input", "maxTokens must be an integer from 1 to 65536."));
    }
    if (request.temperature !== undefined && (!Number.isFinite(request.temperature) || request.temperature < 0 || request.temperature > 2)) {
      return Promise.reject(new InferenceError("invalid_input", "temperature must be a finite number from 0 to 2."));
    }
    if (request.topP !== undefined && (!Number.isFinite(request.topP) || request.topP <= 0 || request.topP > 1)) {
      return Promise.reject(new InferenceError("invalid_input", "topP must be a finite number in (0, 1]."));
    }
    if (request.topLogprobs !== undefined && (!Number.isInteger(request.topLogprobs) || request.topLogprobs < 0 || request.topLogprobs > 20)) {
      return Promise.reject(new InferenceError("invalid_input", "topLogprobs must be an integer from 0 to 20."));
    }
    if (request.seed !== undefined && (!Number.isSafeInteger(request.seed) || request.seed < 0)) {
      return Promise.reject(new InferenceError("invalid_input", "seed must be a non-negative safe integer."));
    }
    if (request.stop !== undefined) {
      if (request.stop.length > 16 || request.stop.some((item) => item.length === 0 || Buffer.byteLength(item, "utf8") > 1024)) {
        return Promise.reject(
          new InferenceError("invalid_input", "stop may contain at most 16 non-empty strings up to 1024 UTF-8 bytes each."),
        );
      }
    }
    let responseSchema: string | undefined;
    if (request.responseSchema !== undefined) {
      try {
        responseSchema =
          typeof request.responseSchema === "string" ? request.responseSchema : JSON.stringify(request.responseSchema);
      } catch {
        return Promise.reject(new InferenceError("invalid_input", "responseSchema could not be encoded as JSON."));
      }
      if (!responseSchema || Buffer.byteLength(responseSchema, "utf8") > 65_536) {
        return Promise.reject(new InferenceError("invalid_input", "responseSchema must be a non-empty JSON Schema of at most 64 KiB."));
      }
    }
    if (request.tools !== undefined) {
      if (request.tools.length > 64) {
        return Promise.reject(new InferenceError("invalid_input", "At most 64 tools may be supplied in one request."));
      }
      for (const tool of request.tools) {
        if (!tool.name || Buffer.byteLength(tool.name, "utf8") > 128 || tool.name.includes("\0")) {
          return Promise.reject(new InferenceError("invalid_input", "Each tool must have a non-empty name of at most 128 bytes."));
        }
        if (
          (tool.description !== undefined && Buffer.byteLength(tool.description, "utf8") > 4096) ||
          (tool.parametersJSON !== undefined && Buffer.byteLength(tool.parametersJSON, "utf8") > 65_536)
        ) {
          return Promise.reject(new InferenceError("invalid_input", "Tool description or parametersJSON exceeds size bounds."));
        }
      }
    }

    const { onDelta, responseSchema: _rawSchema, ...rest } = request;
    const wirePayload = responseSchema !== undefined ? { ...rest, responseSchema } : rest;
    const requestJson = JSON.stringify(wirePayload);
    if (Buffer.byteLength(requestJson, "utf8") > 1_048_576) {
      return Promise.reject(new InferenceError("invalid_input", "The completion request JSON exceeds 1 MiB."));
    }
    if (onDelta) {
      return this.run(
        () =>
          native.completeStream(this.handle, requestJson, (deltaJson) => {
            try {
              onDelta(JSON.parse(deltaJson) as StreamDelta);
            } catch {
              // Ignore malformed delta frames; the final completion envelope reports any error.
            }
          }),
        options,
      );
    }
    return this.run(() => native.complete(this.handle, requestJson), options);
  }

  /** Unloads model memory while keeping this runtime ready for later requests. */
  unload(options: OperationOptions = {}): Promise<void> {
    return this.run<boolean>(() => native.unload(this.handle), options).then(() => undefined);
  }

  /** Cancels pending work, releases every model and the runtime; resolves after the last callback. */
  close(): Promise<void> {
    this.closing ??= this.run<boolean>(() => native.close(this.handle), {}).then(() => undefined);
    return this.closing;
  }

  private run<T>(start: () => NativeOperation, options: OperationOptions): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(new InferenceError("cancelled", "The operation was cancelled."));
    const { operation, result } = start();
    const abort = (): void => {
      native.cancel(this.handle, operation);
    };
    if (operation !== 0n) options.signal?.addEventListener("abort", abort, { once: true });
    return result.then(decode<T>).finally(() => options.signal?.removeEventListener("abort", abort));
  }
}
