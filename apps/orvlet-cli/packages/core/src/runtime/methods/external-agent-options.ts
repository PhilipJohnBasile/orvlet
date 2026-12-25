import { EXTERNAL_AGENT_SESSION_ENTRY_TYPE, type ExternalAgentSessionOptions } from "@orvlet/contracts";
import { publishCurrentAi } from "./ai-runs.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { persistExternalAgentBinding } from "./external-agent-turn.js";
/** Configuration stays in the admitted task command; no prompt/session is created by discovery. */
export async function configureExternalAgentOptions(this: AgentRuntimeInternal, input: { agentId: string; option?: { id: string; value: string } }): Promise<ExternalAgentSessionOptions> {
  const port = this.externalAgent;
  const sessionId = this.sessionId;
  const store = this.sessionStore;
  const branch = this.branchGeneration;
  const assertOwner = () => {
    if (!port || port.agentId !== input.agentId || this.externalAgent !== port || this.sessionId !== sessionId || this.sessionStore !== store || this.branchGeneration !== branch || this.shuttingDown || this.activeTurn || this.activeTurnStartReservation || this.activeForegroundExecution || this.runtimeCommandDrainActive || this.runtimeCommandQueue.hasPending() || this.foregroundPromotionLease) throw new Error("External agent options require the current idle task owner.");
  };
  assertOwner();
  if (!port?.setSessionOption) throw new Error("This external agent does not support changing options.");
  // OpenCode lists its catalog without a prompt; other agents report theirs once their session is open (row 3095).
  const view = port.discoverSessionOptions ? await port.discoverSessionOptions() : port.sessionOptions?.();
  if (!view) throw new Error(`${port.title} reports its models and options after its first message; send one first.`);
  assertOwner();
  await publishCurrentAi(this, this.rootTraceContext);
  assertOwner();
  if (!input.option) return view;
  const chosen = view.options.find(o => o.id === input.option!.id);
  // A model option that allows custom ids accepts one the agent did not list (for agents that hide their models).
  if (!chosen || !(chosen.values.some(v => v.id === input.option!.value) || (chosen.allowCustom === true && chosen.category === "model" && input.option.value.trim() !== "" && input.option.value.length <= 200))) throw new Error("Choose a reported external agent option value.");
  await this.ensureSessionPersistedForExternalActivity("External agent task options");
  assertOwner();
  const result = await port.setSessionOption(input.option.id, input.option.value, async binding => {
    assertOwner();
    if (!store?.saveSessionEntry || !this.sessionPersisted) throw new Error("The task cannot persist its external agent selection.");
    const now = Date.now();
    await store.saveSessionEntry({ id: `${sessionId}:${EXTERNAL_AGENT_SESSION_ENTRY_TYPE}`, sessionID: sessionId, type: EXTERNAL_AGENT_SESSION_ENTRY_TYPE, touchSession: false, time: { created: now, updated: now }, data: binding });
    assertOwner();
  });
  assertOwner();
  // The choice is saved with the task's binding so it returns on resume (row 3095).
  await persistExternalAgentBinding(this, port, undefined, { required: true }).catch(() => undefined);
  return result;
}
