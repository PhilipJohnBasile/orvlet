// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/** Workspace authority is supplied in process by the owner, never read from provider options. */
export interface LookasideWorkspaceAuthority {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly local: boolean;
  readonly enabled: boolean;
  /** Changes on every revocation/regrant, including a revoke followed by re-enable. */
  readonly consentEpoch: string;
}

export interface LookasidePreparedRequest {
  readonly tokenizerRevision: string;
  /** Exact IDs after the loaded model's template/processor, including generation suffix. */
  readonly promptTokens: readonly number[];
  readonly approvedTokens: readonly (readonly number[])[];
  /** Engine-issued lease binding this exact body, tokenizer, template and loaded model. */
  readonly lease: string;
}

/**
 * Async owner ports. Store implementations must perform SQLite IO off the request event loop.
 * Preparation must use the engine's loaded tokenizer, not a decoded-prompt round trip.
 */
export interface LookasideWorkspacePort {
  close?(): Promise<void>;
  authority(): LookasideWorkspaceAuthority | undefined | Promise<LookasideWorkspaceAuthority | undefined>;
  /** Already approved, non-secret user text/files only; never infer approval from messages. */
  approvedText(): Promise<readonly string[]>;
  prepare(input: {
    body: Readonly<Record<string, unknown>>;
    endpoint: string;
    headers: Headers;
    transport: typeof fetch;
    approvedText: readonly string[];
    signal?: AbortSignal | null;
  }): Promise<LookasidePreparedRequest | undefined>;
  exchange(input: {
    workspacePath: string;
    workspaceIdentity: string;
    tokenizerRevision: string;
    approvedTokens: readonly (readonly number[])[];
    promptTokens: readonly number[];
    consentEpoch: string;
    signal: AbortSignal;
  }): Promise<readonly (readonly number[])[] | undefined>;
}

export function lookasideWorkspaceAuthorityKey(value: LookasideWorkspaceAuthority | undefined): string | undefined {
  if (!value || value.local !== true || value.enabled !== true || !value.workspacePath.trim() || !value.consentEpoch.trim()) return undefined;
  const identity = value.workspaceIdentity?.trim() || value.workspacePath;
  // A remote identity never becomes local merely because it has a matching filesystem path.
  if (identity.startsWith("remote:")) return undefined;
  return JSON.stringify([value.workspacePath, identity, value.consentEpoch]);
}
