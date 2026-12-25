import { dirname } from "node:path";
import { workspaceLookasideQuota } from "./workspaceLookasideQuota.js";
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { parentPort, workerData } from "node:worker_threads";
import { LookasideStore, openLookasideStore } from "./engineLookasideStore.js";
import { readWorkspaceLookasideGrant } from "./workspaceLookasideAuthority.js";

const input = workerData as {
  settingsFile: string; workspacePath: string; workspaceIdentity: string; consentEpoch: string;
  tokenizerRevision: string; approvedTokens: number[][]; promptTokens: number[];
};
async function run(): Promise<number[][]> {
  const grant = await readWorkspaceLookasideGrant(input);
  if (!grant || grant.consentEpoch !== input.consentEpoch || grant.approvedText.length !== input.approvedTokens.length) return [];
  const options = { workspaceRoot: input.workspacePath, workspaceIdentity: input.workspaceIdentity,
    tokenizerRevision: input.tokenizerRevision, partitionKey: JSON.stringify([input.workspaceIdentity, input.tokenizerRevision, input.consentEpoch]), enabled: true };
  const path = new LookasideStore(options).path;
  const quota = workspaceLookasideQuota(dirname(path), path);
  if (!quota) return [];
  const store = await openLookasideStore({ ...options, ...quota });
  try {
    if (!store.available) return [];
    for (const ids of input.approvedTokens) {
      store.record({ tokens: ids.slice(-4096), provenance: "approved-workspace-file", deduplicate: true });
    }
    // The final chat suffix generally contains control markers. Populate dynamic keys from
    // the approved corpus and the prepared prompt rather than only that initial suffix.
    const streams = [...input.approvedTokens.map((ids) => ids.slice(-4096)), input.promptTokens.slice(-4096)];
    const keys = new Set<string>();
    const blocks: number[][] = [];
    let remaining = 512;
    // Native indexes every interior key: overlap the last three IDs rather than all 18.
    for (let offset = 0; offset < 4094 && keys.size < 512 && blocks.length < 32 && remaining >= 4; offset += 16) {
      for (const ids of streams) {
        if (offset + 3 > ids.length) continue;
        const prefix = ids.slice(offset, offset + 3);
        const key = prefix.join(",");
        if (keys.has(key)) continue;
        keys.add(key);
        const proposal = store.query({ tokens: prefix, exactMatchTokens: 3, maximumTokens: Math.min(16, remaining - 3) });
        if (proposal?.tokens.length) {
          const block = [...prefix, ...proposal.tokens];
          blocks.push(block); remaining -= block.length;
        }
        if (keys.size >= 512 || blocks.length >= 32 || remaining < 4) break;
      }
    }
    const fresh = await readWorkspaceLookasideGrant(input);
    return fresh?.consentEpoch === input.consentEpoch ? blocks : [];
  } finally { store.close(); }
}
run().then((blocks) => parentPort?.postMessage({ blocks }), () => parentPort?.postMessage({ blocks: [] }));
