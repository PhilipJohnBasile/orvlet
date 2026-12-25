// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** A receipt belongs to the actual HTTP response, never a caller-chosen label or nearby warmup. */
export function validEmittedTokenReceipt(receipt, { requestId, expectedRoute, outputTokens }) {
  return receipt?.version === 1 && receipt?.algorithm === "sha256-int32le" && receipt.available === true && typeof requestId === "string" && requestId.length > 0 &&
    receipt.request_id === requestId && receipt.route === expectedRoute &&
    Number.isSafeInteger(receipt.token_count) && receipt.token_count > 0 && receipt.token_count <= 4096 &&
    receipt.token_count === outputTokens && receipt.output_tokens === outputTokens && typeof receipt.sha256 === "string" && /^[a-f0-9]{64}$/u.test(receipt.sha256);
}
export function readEmittedTokenReceipt(log, expected) {
  const receipts = [];
  for (const line of log.split("\n")) {
    const marker = "[orvlet-engine] emitted_token_receipt: ";
    if (!line.startsWith(marker)) continue;
    try { receipts.push(JSON.parse(line.slice(marker.length))); } catch { return undefined; }
  }
  const matching = receipts.filter((receipt) => receipt?.request_id === expected.requestId);
  return matching.length === 1 && validEmittedTokenReceipt(matching[0], expected) ? matching[0] : undefined;
}
