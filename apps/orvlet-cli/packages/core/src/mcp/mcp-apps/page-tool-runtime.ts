import type { AgentRuntimeInternal } from "../../runtime/internal.js";
import { setMcpAppPageToolsInRegistry, type SetMcpAppPageToolsInput } from "./page-tool-entries.js";

export type { SetMcpAppPageToolsInput } from "./page-tool-entries.js";

/**
 * Replaces one mount's page-registered tools in this session's model-visible tool list
 * (specs/mcp-apps.md, row 1621). The registry is the single owner of the offered tools; the
 * cached contracts are dropped so the next model request sees exactly the live set.
 */
export function setMcpAppPageTools(
  this: AgentRuntimeInternal,
  input: SetMcpAppPageToolsInput,
): { registered: string[] } {
  const registered = setMcpAppPageToolsInRegistry(this.registry, input);
  this.cachedTools = null;
  return { registered };
}
