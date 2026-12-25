// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { isOrvletEngineBaseUrl } from "@orvlet/shared/orvlet-engine";
import type { LookasideWorkspacePort } from "./lookaside-workspace-port.js";

/** Direct engine utility call; bypasses request mapping/capture to avoid recursion or content retention. */
export const prepareWorkspaceLookasideHttp: LookasideWorkspacePort["prepare"] = async (input) => {
  if (!isOrvletEngineBaseUrl(input.endpoint)) return undefined;
  const url = new URL(input.endpoint);
  url.pathname = "/v1/lookaside/prepare"; url.search = ""; url.hash = "";
  const headers = new Headers(input.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  const response = await input.transport(url, { method: "POST", headers, redirect: "error", signal: input.signal,
    body: JSON.stringify({ ...input.body, approved_text: input.approvedText }) });
  if (!response.ok) { await response.body?.cancel(); return undefined; }
  // Bound decoded response bytes before JSON parsing, including chunked responses.
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16 * 1024 * 1024) { await reader.cancel(); return undefined; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof result.model !== "string" || !result.model.trim() || result.model.length > 4096 ||
    typeof result.tokenizer_revision !== "string" || typeof result.preparation_lease !== "string" ||
    !Array.isArray(result.prompt_token_ids) || !Array.isArray(result.approved_token_ids)) return undefined;
  return { tokenizerRevision: result.tokenizer_revision, lease: result.preparation_lease,
    promptTokens: result.prompt_token_ids, approvedTokens: result.approved_token_ids };
};
