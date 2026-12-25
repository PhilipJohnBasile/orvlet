import { resolve } from "node:path";
import type { AgentRuntimeInternal } from "../runtime/internal.js";
import { GOAL_FILE } from "./guard.js";

/** Old candidates had no durable confirmation journal. Do not infer confirmations from a draft. */
export async function hasLegacyInterview(runtime: AgentRuntimeInternal, root: string): Promise<boolean> {
  if (!runtime.sessionStore?.messages) return false;
  const messages = await runtime.sessionStore.messages({ sessionID: runtime.sessionId });
  let interview = false;
  for (const message of messages) for (const part of message.parts) {
    if (part.type !== "tool" || part.state.status !== "completed") continue;
    const input = part.state.input;
    if (part.tool === "Skill" && input.skill === "orvlet-guide:starting-a-new-project") interview = true;
    if (interview && part.tool === "SpecCreate" && input.type === "goal-and-requirements" &&
      typeof input.file_path === "string" && resolve(root, input.file_path) === resolve(root, GOAL_FILE)) return true;
  }
  return false;
}
