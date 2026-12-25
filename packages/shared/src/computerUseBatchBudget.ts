/** Hard total helper deadline for one Computer Use batch. */
export const COMPUTER_USE_BATCH_MAX_TIMEOUT_MS = 230_000;

/** Time reserved after Main's helper deadline for the tool result to reach the runtime. */
export const COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS = 5_000;

const ACTION_TIMEOUT_MS = 15_000;
const WAIT_OVERHEAD_MS = 1_000;
const BETWEEN_ACTIONS_MS = 80;
const TYPE_TEXT_PER_CHARACTER_MS = 30;

/** Structural shape shared by the wire command and CLI's tool input schema. */
export interface ComputerUseBatchTimeoutAction {
  method?: string;
  action?: string;
  text?: string;
  seconds?: number;
}

/**
 * Estimates one batch against the native helper's sequential execution path. Keep this formula
 * shared by Main admission and the CLI tool deadline so neither layer can expire first.
 */
export function estimateComputerUseBatchTimeoutMs(actions: readonly ComputerUseBatchTimeoutAction[]): number {
  const actionTimeoutMs = actions.reduce((total, action) => {
    const method = action.method ?? action.action;
    if (method === "typeText" || method === "type_text") {
      return total + ACTION_TIMEOUT_MS + (action.text?.length ?? 0) * TYPE_TEXT_PER_CHARACTER_MS;
    }
    if (method === "wait") {
      return total + (action.seconds ?? 0) * 1_000 + WAIT_OVERHEAD_MS;
    }
    return total + ACTION_TIMEOUT_MS;
  }, 0);

  return Math.ceil(actionTimeoutMs + Math.max(0, actions.length - 1) * BETWEEN_ACTIONS_MS);
}
