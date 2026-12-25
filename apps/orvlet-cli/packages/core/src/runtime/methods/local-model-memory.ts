import { createSessionEvent, SessionEventType } from "@orvlet/contracts";
import type { ExploreSubagentRuntimeRequest, Model } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  formatMemoryBytes,
  getLocalModelMemoryGate,
  localModelMemoryRequestFor,
  needsLocalModelMemoryAdmission,
  type LocalModelMemoryRequest,
  type LocalModelMemoryTicket,
} from "../local-model-memory-admission.js";
import {
  getProviderSlotGate,
  providerSlotRequestFor,
  type ProviderSlotTicket,
  type ProviderSlotWaitStatus,
} from "../provider-slot-admission.js";
import { isStaleBranchRuntimeTaskEvent } from "./runtime-command-generation.js";

/** Both admissions of one start; releasing it releases the memory ticket and then the slot. */
function combineTickets(
  slot: ProviderSlotTicket | undefined,
  memory: LocalModelMemoryTicket | undefined,
): LocalModelMemoryTicket | undefined {
  if (!slot) return memory;
  return {
    waited: slot.waited || memory?.waited === true,
    waitedMs: slot.waitedMs + (memory?.waitedMs ?? 0),
    release: () => {
      memory?.release();
      slot.release();
    },
  };
}

/**
 * Waits for a free slot of the subagent model's provider when it has a Parallel requests limit
 * (the row shows Waiting for a free slot, a `subagent_message` carrying `slotWait`), then until a
 * subagent's model, served from this Mac, fits in memory
 * (specs/local-model-agent-aids.md "Memory admission for local subagents"). While it waits the
 * parent conversation's subagent row shows Waiting for memory (a `subagent_message` carrying
 * `memoryWait`), the wait keeps the inactivity watchdog alive, and aborting the parent cancels it.
 * Returns undefined for models that are not gated.
 */
export async function admitSubagentLocalModelMemory(
  this: AgentRuntimeInternal,
  input: { model: Model; request: ExploreSubagentRuntimeRequest; signal?: AbortSignal },
): Promise<LocalModelMemoryTicket | undefined> {
  const { model, request } = input;
  const emitWait = async (payload: Record<string, unknown>) => {
    const event = createSessionEvent(
      SessionEventType.SubagentMessage,
      this.sessionId,
      { agentId: request.agentId, childSessionId: request.sessionId, ...payload },
      { turnId: request.traceContext.turnId, traceId: request.traceContext.traceId },
    );
    if (isStaleBranchRuntimeTaskEvent(this, event)) return;
    await this.appendEvent(event, request.traceContext);
  };
  // A provider with a Parallel requests limit admits a limited number of subagents at a time
  // (specs/local-model-agent-aids.md "Parallel request slots"); the slot comes before memory.
  const slotRequest = providerSlotRequestFor(model);
  let slotNotice: Promise<void> | undefined;
  const slot = slotRequest
    ? await getProviderSlotGate().admit({
        ...slotRequest,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        onWaiting: (status: ProviderSlotWaitStatus) => {
          this.logger?.info("Subagent is waiting for a free slot before it starts", {
            agentId: request.agentId,
            childSessionId: request.sessionId,
            provider: status.providerKey,
            limit: status.limit,
            position: status.position,
          });
          slotNotice = emitWait({ slotWait: true, provider: status.providerKey, limit: status.limit }).catch(
            () => undefined,
          );
        },
        onWaitTick: () => request.reportActivity?.(),
      })
    : undefined;
  if (slotNotice) {
    await slotNotice;
    await emitWait({ slotWait: false, waitedMs: slot?.waitedMs ?? 0 }).catch(() => undefined);
  }
  if (!needsLocalModelMemoryAdmission(model)) return combineTickets(slot, undefined);
  let waitingNotice: Promise<void> | undefined;
  const emitMemoryWait = (memoryWait: boolean, detail: Record<string, unknown>) =>
    emitWait({ memoryWait, ...detail });
  const memoryRequest = localModelMemoryRequestFor(model);
  let ticket: LocalModelMemoryTicket;
  try {
    ticket = await getLocalModelMemoryGate().admit({
    ...memoryRequest,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    onWaiting: (status) => {
      this.logger?.info("Subagent is waiting for memory before it starts", {
        agentId: request.agentId,
        childSessionId: request.sessionId,
        model: status.modelKey,
        estimate: formatMemoryBytes(status.estimateBytes),
        free: formatMemoryBytes(status.freeBytes),
        reserve: formatMemoryBytes(status.reserveBytes),
      });
      waitingNotice = emitMemoryWait(true, {
        model: status.modelKey,
        estimateBytes: status.estimateBytes,
        freeBytes: status.freeBytes,
      }).catch(() => undefined);
    },
    onWaitTick: () => request.reportActivity?.(),
  });
  } catch (error) {
    slot?.release();
    throw error;
  }
  if (waitingNotice) {
    await waitingNotice;
    this.logger?.info("Subagent admitted after waiting for memory", {
      agentId: request.agentId,
      model: memoryRequest.modelKey,
      waitedMs: ticket.waitedMs,
    });
    await emitMemoryWait(false, { waitedMs: ticket.waitedMs }).catch(() => undefined);
  }
  return combineTickets(slot, ticket);
}

/**
 * Waits for a free slot of the session model's provider (when it has a Parallel requests limit),
 * then until the model fits in memory when it is served from this Mac; used by the workflow driver
 * before an actor's turn. Resolves undefined when the model is not gated or cannot be resolved
 * (the turn then reports its own model error).
 */
export async function admitSessionModelMemory(
  this: AgentRuntimeInternal,
  options: SessionModelAdmissionOptions = {},
): Promise<LocalModelMemoryTicket | undefined> {
  const selection = this.getSessionModelSelection();
  if (!selection) return undefined;
  let model: Model;
  try {
    model = this.modelFactory({ selection });
  } catch {
    return undefined;
  }
  const { onSlotWaiting, ...memoryOptions } = options;
  const slotRequest = providerSlotRequestFor(model);
  const slot = slotRequest
    ? await getProviderSlotGate().admit({
        ...slotRequest,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(onSlotWaiting === undefined ? {} : { onWaiting: onSlotWaiting }),
      })
    : undefined;
  if (!needsLocalModelMemoryAdmission(model)) return combineTickets(slot, undefined);
  try {
    return combineTickets(
      slot,
      await getLocalModelMemoryGate().admit({ ...localModelMemoryRequestFor(model), ...memoryOptions }),
    );
  } catch (error) {
    slot?.release();
    throw error;
  }
}

/** Options of a session's start admission: memory callbacks plus the slot wait notice. */
export type SessionModelAdmissionOptions = Pick<LocalModelMemoryRequest, "signal" | "onWaiting" | "onWaitTick"> & {
  readonly onSlotWaiting?: (status: ProviderSlotWaitStatus) => void;
};
