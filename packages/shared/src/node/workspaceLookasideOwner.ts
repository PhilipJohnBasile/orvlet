import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { acquireFileLock } from "./atomicFileLock.js";
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { Worker } from "node:worker_threads";
import { readWorkspaceLookasideGrant } from "./workspaceLookasideAuthority.js";
import { workspaceLookasideWorkerSource } from "./workspaceLookasideWorker.generated.js";
export { readWorkspaceLookasideGrant } from "./workspaceLookasideAuthority.js";

/** Per-app owner of disposable worker handles only; settings and task state have existing owners. */
export class WorkspaceLookasideOwner {
  private readonly workers = new Set<Worker>();
  private closed = false;
  constructor(private readonly workspace: { settingsFile: string; workspacePath: string; workspaceIdentity: string; remote: boolean }) {}
  get activeWorkerCount(): number { return this.workers.size; }
  async grant() { return this.closed ? undefined : readWorkspaceLookasideGrant(this.workspace); }
  async exchange(input: { tokenizerRevision: string; consentEpoch: string; approvedTokens: readonly (readonly number[])[];
    promptTokens: readonly number[]; signal: AbortSignal }): Promise<readonly (readonly number[])[]> {
    const grant = await this.grant();
    if (!grant || grant.consentEpoch !== input.consentEpoch || input.signal.aborted || this.closed) return [];
    const directory = join(this.workspace.workspacePath, ".orvlet");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireFileLock(join(directory, "lookaside-quota"), [10, 20], 50, 150);
      if (this.closed || input.signal.aborted) return [];
      return await new Promise((resolve) => {
      const worker = new Worker(workspaceLookasideWorkerSource, { eval: true, workerData: { ...this.workspace,
        tokenizerRevision: input.tokenizerRevision, consentEpoch: input.consentEpoch,
        approvedTokens: input.approvedTokens, promptTokens: input.promptTokens } });
      this.workers.add(worker);
      let finished = false;
      const finish = (blocks: readonly (readonly number[])[] = []) => {
        if (finished) return;
        finished = true; input.signal.removeEventListener("abort", abort);
        void worker.terminate().finally(() => { this.workers.delete(worker); resolve(blocks); });
      };
      const abort = () => finish();
      worker.once("message", (message) => finish(Array.isArray(message?.blocks) ? message.blocks : []));
      worker.once("error", () => finish());
      worker.once("exit", () => finish());
      input.signal.addEventListener("abort", abort, { once: true });
      if (input.signal.aborted || this.closed) finish();
      });
    } catch { return []; }
    finally { await release?.(); }
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.workers].map((worker) => worker.terminate()));
    this.workers.clear();
  }
}
