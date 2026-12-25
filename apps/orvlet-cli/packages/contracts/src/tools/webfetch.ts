// ============================================================
// WebFetch Tool - URL fetch and extraction
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { ToolCallId, TraceId } from "../interfaces/shared.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// -----------------------------------------------
// Input Schema
// -----------------------------------------------

export const WebFetchInputSchema = z.object({
  url: z.string().url().describe("The URL to fetch content from"),
  prompt: z.string().describe("The prompt to run on the fetched content"),
});

export type WebFetchInput = z.infer<typeof WebFetchInputSchema>;

export const WebFetchInputJsonSchema = lazyToolJsonSchema(WebFetchInputSchema);

// -----------------------------------------------
// Output Types
// -----------------------------------------------

export interface WebFetchRedirect {
  from: string;
  to: string;
  status: number;
}

export interface WebFetchOutput {
  url: string;
  finalUrl: string;
  status: number;
  statusText: string;
  contentType: string;
  bytes: number;
  durationMs: number;
  result: string;
  cacheHit: boolean;
  redirects: WebFetchRedirect[];
  artifactUri?: string;
  artifactPath?: string;
  truncated: boolean;
}

export const WebFetchRedirectSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    status: contractInteger().nonnegative(),
  })
  .strict();

export const WebFetchOutputSchema = z
  .object({
    url: z.string(),
    finalUrl: z.string(),
    status: contractInteger().nonnegative(),
    statusText: z.string(),
    contentType: z.string(),
    bytes: contractInteger().nonnegative(),
    durationMs: contractInteger().nonnegative(),
    result: z.string(),
    cacheHit: z.boolean(),
    redirects: z.array(WebFetchRedirectSchema),
    artifactUri: z.string().optional(),
    artifactPath: z.string().optional(),
    truncated: z.boolean(),
  })
  .strict();

export const WebFetchOutputJsonSchema = lazyToolJsonSchema(WebFetchOutputSchema);

// -----------------------------------------------
// Tool Call Structure
// -----------------------------------------------

export interface WebFetchToolCall {
  id: ToolCallId;
  name: "WebFetch";
  input: WebFetchInput;
  traceId: TraceId;
  startedAt: Date;
}

export interface WebFetchToolResult {
  toolCallId: ToolCallId;
  output: WebFetchOutput;
  traceId: TraceId;
  durationMs: number;
}

// -----------------------------------------------
// WebFetch Errors
// -----------------------------------------------

export const WebFetchErrorCode = {
  InvalidUrl: "webfetch_invalid_url",
  UnsupportedProtocol: "webfetch_unsupported_protocol",
  CredentialsInUrl: "webfetch_credentials_in_url",
  MissingRedirectLocation: "webfetch_missing_redirect_location",
  UnsafeRedirect: "webfetch_unsafe_redirect",
  EgressBlocked: "webfetch_egress_blocked",
  TooManyRedirects: "webfetch_too_many_redirects",
  ResponseTooLarge: "webfetch_response_too_large",
  FetchFailed: "webfetch_fetch_failed",
  ProcessingFailed: "webfetch_processing_failed",
} as const;

export type WebFetchErrorCode = (typeof WebFetchErrorCode)[keyof typeof WebFetchErrorCode];
