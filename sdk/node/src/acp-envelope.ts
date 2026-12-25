// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Runtime validation of the JSON-RPC envelopes the agent sends (specs/sdk-embedding.md, "ACP
// protocol failure and startup cleanup").

export interface AcpMessage {
  id?: number | string;
  method?: string;
  params?: any;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAcpMessage(value: unknown): value is AcpMessage {
  if (!isRecord(value) || value.jsonrpc !== "2.0") return false;
  if (value.id !== undefined && typeof value.id !== "string" &&
      !(typeof value.id === "number" && Number.isSafeInteger(value.id))) return false;
  if (value.method !== undefined) {
    if (typeof value.method !== "string" || !value.method || "result" in value || "error" in value) return false;
    const params = value.params;
    if (value.method === "session/update") {
      return isRecord(params) && typeof params.sessionId === "string" && !!params.sessionId &&
        isRecord(params.update) && typeof params.update.sessionUpdate === "string";
    }
    if (value.method === "session/request_permission") {
      return value.id !== undefined && isRecord(params) && typeof params.sessionId === "string" &&
        !!params.sessionId && isRecord(params.toolCall) && typeof params.toolCall.toolCallId === "string" &&
        (params.toolCall.title === undefined || typeof params.toolCall.title === "string") &&
        (params.toolCall.kind === undefined || typeof params.toolCall.kind === "string") &&
        Array.isArray(params.options) && params.options.every((option: unknown) =>
          isRecord(option) && typeof option.optionId === "string" && !!option.optionId &&
          typeof option.name === "string" && typeof option.kind === "string");
    }
    if (value.method === "$/cancel_request") {
      return isRecord(params) && (typeof params.requestId === "string" ||
        (typeof params.requestId === "number" && Number.isSafeInteger(params.requestId)));
    }
    return true;
  }
  if (value.id === undefined || ("result" in value) === ("error" in value)) return false;
  return !("error" in value) || (isRecord(value.error) && typeof value.error.code === "number" &&
    Number.isSafeInteger(value.error.code) && typeof value.error.message === "string");
}
