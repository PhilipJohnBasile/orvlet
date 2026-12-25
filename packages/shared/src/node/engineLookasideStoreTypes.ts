// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { LookasideUnavailableReason } from "./engineLookasideStoreSupport.js";

export type LookasideWriteRefusal =
  | "disabled"
  | "unavailable"
  | "provenance_refused"
  | "empty_input"
  | "text_too_large"
  | "tokens_invalid"
  | "write_failed";

export interface LookasideStoreStatus {
  enabled: boolean;
  available: boolean;
  reason?: LookasideUnavailableReason;
  path: string;
  snippets: number;
  ngrams: number;
  bytes: number;
  maxBytes: number;
  maxNgrams: number;
  maxSnippets: number;
}

export interface LookasideWriteResult {
  written: boolean;
  snippets: number;
  ngrams: number;
  reason?: LookasideWriteRefusal;
}

export interface LookasideRecordInput {
  /** The approved text. Stored as a snippet; token n-grams are derived when tokens are supplied. */
  text?: string;
  /** Token ids for the same approved text, from the engine's tokenizer. */
  tokens?: readonly number[];
  /** BCP-47-ish tag or the engine's language id; lower-cased, default `plain`. */
  language?: string;
  /** Only user-produced or user-approved sources may reach the store. */
  provenance: string;
  /** Idempotent approved-corpus ingestion in one revision/consent partition. */
  deduplicate?: boolean;
  /** Milliseconds since the epoch; defaults to the store's clock. */
  at?: number;
}

export interface LookasideQueryInput {
  tokens: readonly number[];
  /** Engine wire source indexes exactly three tokens; never fall back to a two-token match. */
  exactMatchTokens?: 3;
  language?: string;
  /** Caps the continuation at 1–16 tokens; defaults to 16. */
  maximumTokens?: number;
  /** Defaults to the store's clock. */
  now?: number;
  /**
   * Set true to advance uses/recency at proposal time. The engine path leaves this false and calls
   * `recordAccepted` after verification, so a rejected candidate never raises confidence.
   */
  updateUsage?: boolean;
}

export interface OpenLookasideStoreOptions {
  /** The workspace root; the database is `<root>/.orvlet/lookaside.sqlite`. */
  workspaceRoot: string;
  /** Authoritative identity; remote identities must be rejected by the local workspace owner. */
  workspaceIdentity?: string;
  /** Exact loaded-tokenizer revision. Legacy unpartitioned stores fail closed when supplied. */
  tokenizerRevision?: string;
  /** Separate durable file per tokenizer/consent partition; legacy callers keep lookaside.sqlite. */
  partitionKey?: string;
  /** Opt-in per workspace. The default is false and creates no directory or file. */
  enabled?: boolean;
  /** Injectable clock for deterministic tests and receipts. */
  now?: () => number;
  maxBytes?: number;
  maxNgrams?: number;
  maxSnippets?: number;
}
