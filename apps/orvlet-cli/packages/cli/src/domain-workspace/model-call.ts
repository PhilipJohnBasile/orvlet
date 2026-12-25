// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One JSON request to the user's configured model through the ordinary provider adapter, for the
// domain workspaces' model steps (health ask, filings research, legal draft, analytics ask). The
// caller decides admission before calling; Work offline and provider rules apply as for any request.
import type { ModelInputMessage } from "@orvlet/contracts";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { CLI_VERSION } from "../cli-version.js";
import { openHeadlessApp } from "../headless-app.js";
import { DomainError } from "./store.js";
import { extractJsonObject } from "./text.js";

export interface DomainModelRequest {
  ctx: RunContext;
  deps: RunDependencies;
  workingDirectory: string;
  /** `provider/model`. */
  model: string;
  system: string;
  user: string;
  jsonSchema: Record<string, unknown>;
  querySource: string;
  maxOutputTokens?: number;
}

export interface DomainModelReply {
  text: string;
  parsed: unknown;
  parseError: string | null;
  structuredOutput: "json-schema" | "text";
  requestsSent: number;
  usage: { inputTokens: number; outputTokens: number } | null;
}

function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    out.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
}

function structuredOutputUnsupported(error: unknown): boolean {
  return chain(error).some((entry) => entry instanceof Error && entry.message === "Model does not support structured output");
}

export async function requestDomainJson(input: DomainModelRequest): Promise<DomainModelReply> {
  const slash = input.model.indexOf("/");
  if (slash <= 0 || slash === input.model.length - 1) {
    throw new DomainError("invalid_input", "--model must look like <provider>/<model>.");
  }
  const base = { providerId: input.model.slice(0, slash), modelId: input.model.slice(slash + 1) };
  const opened = await openHeadlessApp({
    deps: input.deps,
    options: { force: false, json: false, noColor: true, verbose: false },
    version: CLI_VERSION,
    workingDirectory: input.workingDirectory,
    model: input.model,
  });
  try {
    const known = opened.app
      .listModels()
      .some((option) => option.ref.providerId === base.providerId && option.ref.modelId === base.modelId);
    if (!known) throw new DomainError("invalid_input", `The model ${input.model} is not configured in Orvlet.`);
    const selection = opened.app.completeModelSelection?.(base) ?? base;
    const messages: ModelInputMessage[] = [
      { role: "system", content: input.system },
      { role: "user", content: [{ type: "text", text: input.user }] },
    ];
    let requestsSent = 0;
    const send = async (mode: "json-schema" | "text") => {
      requestsSent += 1;
      return await opened.app.generateWorkspaceText({
        selection,
        messages,
        querySource: input.querySource,
        temperature: 0,
        maxOutputTokens: input.maxOutputTokens ?? 2048,
        ...(mode === "json-schema" ? { responseJsonSchema: input.jsonSchema } : {}),
      });
    };
    let structuredOutput: "json-schema" | "text" = "json-schema";
    let result;
    try {
      result = await send("json-schema");
    } catch (error) {
      if (!structuredOutputUnsupported(error)) throw error;
      // Refused before anything was sent: one resend with the contract in the prompt only.
      requestsSent -= 1;
      structuredOutput = "text";
      result = await send("text");
    }
    let parsed: unknown = null;
    let parseError: string | null = null;
    try {
      parsed = extractJsonObject(result.text);
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
    }
    return {
      text: result.text,
      parsed,
      parseError,
      structuredOutput,
      requestsSent,
      usage: result.usage
        ? { inputTokens: Math.floor(result.usage.inputTokens ?? 0), outputTokens: Math.floor(result.usage.outputTokens ?? 0) }
        : null,
    };
  } finally {
    await opened.close();
  }
}
