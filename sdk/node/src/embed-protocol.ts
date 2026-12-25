// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// The embed protocol (specs/embedded-chat-ui.md): runtime validation of what an untrusted chat
// embed sends, conversion of its attachments into ACP prompt content, and the reduced updates the
// embed is allowed to see.
import type { PromptContent, SessionUpdate } from "./acp-client.js";

export const EMBED_PROTOCOL_VERSION = 1;

export type EmbedErrorCode =
  | "undeclared"
  | "not_permitted"
  | "invalid_params"
  | "not_pending"
  | "busy"
  | "no_session"
  | "not_found"
  | "failed";

export interface EmbedRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export type EmbedResponse =
  | { id: string | number | null; ok: true; result: unknown }
  | { id: string | number | null; ok: false; error: { code: EmbedErrorCode; message: string } };

export interface EmbedEvent {
  event: "session" | "history" | "update" | "approval" | "approval_resolved" | "turn_end" | "error";
  data: Record<string, unknown>;
}

export interface EmbedAttachmentPolicy {
  maxCount: number;
  maxBytes: number;
}

export class EmbedRequestError extends Error {
  constructor(
    readonly code: EmbedErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EmbedRequestError";
  }
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_TEXT = 100_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new EmbedRequestError("invalid_params", `Unexpected field in ${what}.`);
  }
}

/** Parses one message from the embed; anything that is not a well-formed request is refused. */
export function parseEmbedRequest(message: unknown): EmbedRequest {
  if (!isRecord(message)) throw new EmbedRequestError("invalid_params", "The request is not an object.");
  onlyKeys(message, ["id", "method", "params"], "the request");
  const { id, method, params } = message;
  if (!(typeof id === "string" && id.length > 0 && id.length <= 128) && !(typeof id === "number" && Number.isSafeInteger(id))) {
    throw new EmbedRequestError("invalid_params", "The request id is invalid.");
  }
  if (typeof method !== "string" || method.length === 0 || method.length > 64) {
    throw new EmbedRequestError("invalid_params", "The request method is invalid.");
  }
  if (params !== undefined && !isRecord(params)) throw new EmbedRequestError("invalid_params", "The request params are invalid.");
  return { id, method, ...(params ? { params } : {}) };
}

/** Params of a method that takes none. */
export function expectNoParams(request: EmbedRequest): void {
  if (request.params && Object.keys(request.params).length > 0) {
    throw new EmbedRequestError("invalid_params", `${request.method} takes no parameters.`);
  }
}

/** A string param of the exact allowed shape. */
export function stringParams(request: EmbedRequest, keys: readonly string[]): Record<string, string> {
  const params = request.params ?? {};
  onlyKeys(params, keys, request.method);
  const result: Record<string, string> = {};
  for (const key of keys) {
    const value = params[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 256) {
      throw new EmbedRequestError("invalid_params", `${request.method} needs ${key}.`);
    }
    result[key] = value;
  }
  return result;
}

function attachmentName(value: unknown): string {
  // oxlint-disable-next-line no-control-regex
  if (typeof value !== "string" || value.length === 0 || value.length > 200 || /[/\\\u0000-\u001f\u007f]/u.test(value) || value === "." || value === "..") {
    throw new EmbedRequestError("invalid_params", "An attachment name is invalid.");
  }
  return value;
}

/** Converts a `prompt` request into ACP prompt content under the host's attachment policy. */
export function promptContent(request: EmbedRequest, policy: false | EmbedAttachmentPolicy): PromptContent[] {
  const params = request.params ?? {};
  onlyKeys(params, ["text", "attachments"], "prompt");
  const text = params.text ?? "";
  if (typeof text !== "string" || text.length > MAX_TEXT) throw new EmbedRequestError("invalid_params", "The prompt text is invalid.");
  const content: PromptContent[] = text.trim() ? [{ type: "text", text }] : [];
  const attachments = params.attachments ?? [];
  if (!Array.isArray(attachments)) throw new EmbedRequestError("invalid_params", "Attachments must be a list.");
  if (attachments.length > 0 && !policy) throw new EmbedRequestError("not_permitted", "This host does not accept attachments.");
  if (policy && attachments.length > policy.maxCount) throw new EmbedRequestError("not_permitted", "Too many attachments.");
  for (const entry of attachments) {
    if (!isRecord(entry)) throw new EmbedRequestError("invalid_params", "An attachment is invalid.");
    const name = attachmentName(entry.name);
    const mimeType = entry.mimeType;
    if (typeof mimeType !== "string" || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(mimeType)) {
      throw new EmbedRequestError("invalid_params", "An attachment type is invalid.");
    }
    if (typeof entry.text === "string" && entry.data === undefined) {
      onlyKeys(entry, ["name", "mimeType", "text"], "an attachment");
      if (Buffer.byteLength(entry.text, "utf8") > (policy as EmbedAttachmentPolicy).maxBytes) {
        throw new EmbedRequestError("not_permitted", "An attachment is too large.");
      }
      content.push({ type: "resource", resource: { uri: `attachment:///${encodeURIComponent(name)}`, text: entry.text, mimeType } });
    } else if (typeof entry.data === "string" && entry.text === undefined) {
      onlyKeys(entry, ["name", "mimeType", "data"], "an attachment");
      if (!IMAGE_TYPES.has(mimeType.toLowerCase())) throw new EmbedRequestError("not_permitted", "Only PNG, JPEG, GIF and WebP images can be attached.");
      if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(entry.data)) throw new EmbedRequestError("invalid_params", "Image data must be base64.");
      if (Buffer.from(entry.data, "base64").byteLength > (policy as EmbedAttachmentPolicy).maxBytes) {
        throw new EmbedRequestError("not_permitted", "An attachment is too large.");
      }
      content.push({ type: "image", mimeType: mimeType.toLowerCase(), data: entry.data });
    } else {
      throw new EmbedRequestError("invalid_params", "An attachment needs text or image data.");
    }
  }
  if (content.length === 0) throw new EmbedRequestError("invalid_params", "The prompt is empty.");
  return content;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === "content" && isRecord(item.content) && typeof item.content.text === "string") parts.push(item.content.text);
    if (item.type === "diff" && typeof item.path === "string") parts.push(`${item.path}\n${typeof item.newText === "string" ? item.newText : ""}`);
  }
  return parts.length > 0 ? clip(parts.join("\n"), 4_000) : undefined;
}

/** The part of an ACP session update that the embed may render, or undefined when none is. */
export function reduceUpdate(update: SessionUpdate, showToolInput: boolean): Record<string, unknown> | undefined {
  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "user_message_chunk") {
    const content = update.content as { text?: unknown } | undefined;
    return typeof content?.text === "string" ? { kind, text: content.text } : undefined;
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    const reduced: Record<string, unknown> = { kind, toolCallId: String(update.toolCallId ?? "") };
    if (typeof update.title === "string") reduced.title = clip(update.title, 300);
    if (typeof update.kind === "string") reduced.toolKind = update.kind;
    if (typeof update.status === "string") reduced.status = update.status;
    if (showToolInput && update.rawInput !== undefined) reduced.input = clip(JSON.stringify(update.rawInput), 2_000);
    const output = contentText(update.content);
    if (output !== undefined) reduced.output = output;
    return reduced;
  }
  if (kind === "plan" && Array.isArray(update.entries)) {
    return {
      kind,
      entries: update.entries.filter(isRecord).map((entry) => ({ text: clip(String(entry.content ?? ""), 500), status: String(entry.status ?? "") })),
    };
  }
  return undefined;
}

/** A preview of a tool's input for an approval card. */
export function inputPreview(rawInput: unknown): string | undefined {
  return rawInput === undefined ? undefined : clip(JSON.stringify(rawInput), 2_000);
}
