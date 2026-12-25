// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/** One WebFetch call of an actor of this run (the facade's `WebFetchReceipt`). */
export interface WorkflowWebFetchReceipt {
  readonly actor: string;
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly truncated: boolean;
}

