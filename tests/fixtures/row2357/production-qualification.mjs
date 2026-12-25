// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { validEmittedTokenReceipt } from "./emitted-token-receipt.mjs";
const pairs = [["copy-1-plain", "copy-1-lookaside"], ["copy-2-plain", "copy-2-lookaside"],
  ["copy-3-plain", "copy-3-lookaside"], ["chat-plain", "chat-lookaside"], ["low-chat-plain", "low-acceptance"]];
/** Equal visible bytes and their tokenization alone do not establish sampled-token identity. */
export function productionLookasideQualification({ smoke, failures, rows = [] }) {
  const ids = rows.map((row) => row.providerRequestId);
  const rawTokenIdentityVerified = !smoke && new Set(ids).size === rows.length && pairs.every((labels) => {
    const matched = labels.map((label) => rows.filter((row) => row.label === label));
    if (!matched.every((items) => items.length === 1)) return false;
    const pair = matched.map((items) => items[0]);
    return pair.every((row, index) => validEmittedTokenReceipt(row.emittedTokenReceipt, {
      requestId: row.providerRequestId, expectedRoute: index === 0 ? "serial" : "mtp", outputTokens: row.usage?.outputTokens,
    })) && pair[0].emittedTokenReceipt.sha256 === pair[1].emittedTokenReceipt.sha256 &&
      pair[0].emittedTokenReceipt.token_count === pair[1].emittedTokenReceipt.token_count;
  });
  const runtimeChecksPassed = !smoke && failures.length === 0;
  return {
    qualified: runtimeChecksPassed && rawTokenIdentityVerified, runtimeChecksPassed, rawTokenIdentityVerified,
    outputParityEvidence: rawTokenIdentityVerified ? "native emitted-token sha256-int32le hash/count plus identical UTF-8 and loaded-tokenizer re-tokenization" :
      "identical UTF-8 output plus re-tokenization by the same loaded native tokenizer",
    failures: [...failures, ...(!smoke && !rawTokenIdentityVerified ? ["raw emitted-token identity witness absent, invalid or unequal in production pairs"] : [])],
  };
}
