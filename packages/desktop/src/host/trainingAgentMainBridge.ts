/** The window Host's port to Main's training agent service (row 2814): plan and start requests over the private Host channel. */
import { randomUUID } from "node:crypto";
import { HostResponseTypes } from "@orvlet/shared/channels";
import { hostTrainingAgentRequestSchema, type HostTrainingAgentRequest, type HostTrainingAgentResult, type TrainingAgentJob, type TrainingAgentPlan } from "@orvlet/shared/training-agent";

export interface TrainingAgentMainBridge {
  plan(job: TrainingAgentJob, successCriteria: string[]): Promise<TrainingAgentPlan>;
  start(plan: TrainingAgentPlan): Promise<NonNullable<HostTrainingAgentResult["started"]>>;
  handleResult(message: HostTrainingAgentResult): void;
  dispose(): void;
}

export function createTrainingAgentMainBridge(options: { postToMain(message: unknown): void; timeoutMs?: number }): TrainingAgentMainBridge {
  const pending = new Map<string, { resolve(value: HostTrainingAgentResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;
  const request = (body: Omit<HostTrainingAgentRequest, "type" | "requestId">): Promise<HostTrainingAgentResult> => {
    if (disposed) return Promise.reject(new Error("This window is closing."));
    const requestId = randomUUID();
    const message = hostTrainingAgentRequestSchema.parse({ type: HostResponseTypes.TrainingAgentRequest, requestId, ...body });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error("Training did not answer in time.")); }, options.timeoutMs ?? 120_000);
      pending.set(requestId, { resolve, reject, timer });
      try { options.postToMain(message); } catch { pending.delete(requestId); clearTimeout(timer); reject(new Error("Training is not reachable from this window.")); }
    });
  };
  return {
    async plan(job, successCriteria) {
      const result = await request({ action: "plan", job, successCriteria });
      if (!result.ok || !result.plan) throw new Error(result.error ?? "No plan was made.");
      return result.plan;
    },
    async start(plan) {
      const result = await request({ action: "start", plan });
      if (!result.ok || !result.started) throw new Error(result.error ?? "The job did not start.");
      return result.started;
    },
    handleResult(message) {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      entry.resolve(message);
    },
    dispose() {
      disposed = true;
      for (const [id, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error("This window is closing.")); pending.delete(id); }
    },
  };
}
