// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Json } from "@orvlet/shared/server-workflows";
import { ServerWorkflowStore } from "./store.js";

export function evaluateWorkflowAuthoringSafety(input: {
  deterministic: boolean;
  webhookFanout?: number;
  idempotencyKey?: string;
  sideEffects: boolean;
  replayGuard: boolean;
  perActionApproval: boolean;
}) {
  const findings: string[] = [];
  if (!input.deterministic) findings.push("nondeterministic-trigger");
  if (
    input.webhookFanout !== undefined &&
    (!Number.isSafeInteger(input.webhookFanout) ||
      input.webhookFanout < 1 ||
      input.webhookFanout > 60)
  )
    findings.push("unbounded-webhook");
  if (!input.idempotencyKey?.trim()) findings.push("missing-start-key");
  if (input.sideEffects && !input.replayGuard) findings.push("unsafe-replay");
  if (input.sideEffects && !input.perActionApproval) findings.push("missing-approval");
  return findings;
}

/** Rebind the owner to the returned store at each checkpoint, after all writes have settled. */
export async function evaluateWorkflowReplay(
  observe: (store: ServerWorkflowStore, checkpoint: () => ServerWorkflowStore) => Promise<Json>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-workflow-eval-"));
  try {
    const uninterrupted = new ServerWorkflowStore(join(dir, "uninterrupted.json"));
    const replayFile = join(dir, "replayed.json");
    const expected = await observe(uninterrupted, () => uninterrupted);
    const replayed = await observe(
      new ServerWorkflowStore(replayFile),
      () => new ServerWorkflowStore(replayFile),
    );
    const findings = isDeepStrictEqual(expected, replayed) ? [] : ["unsafe-replay"];
    return { findings, expected, replayed };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
