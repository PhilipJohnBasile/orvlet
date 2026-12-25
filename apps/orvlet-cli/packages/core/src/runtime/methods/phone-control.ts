// Phone-local conversations in an open runtime (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
import { PHONE_CONTROL_TOOL_NAME } from "@orvlet/contracts";
import { PHONE_LOCAL_REFUSED_TOOL_NAMES, type PhoneControlRuntimePreference } from "@orvlet/shared/phone-control";
import type { ModelToolContract } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createPhoneControlToolEntry } from "../../tool/handlers/phone-control.js";

/** Tools a phone-local conversation never sees: web, cross-chat, browser, MCP (user, plugin, inherited). */
export function isPhoneLocalRefusedTool(name: string): boolean {
  return PHONE_LOCAL_REFUSED_TOOL_NAMES.includes(name) || name.startsWith("mcp__") || /^browser/iu.test(name) || name === "node_repl";
}

export function filterPhoneLocalVisibleTools(runtime: AgentRuntimeInternal, tools: ModelToolContract[]): ModelToolContract[] {
  const preference = runtime.config.phoneControl;
  if (!preference?.localOnly) return tools.filter((tool) => tool.name !== PHONE_CONTROL_TOOL_NAME);
  return tools.filter((tool) => !isPhoneLocalRefusedTool(tool.name) && (tool.name !== PHONE_CONTROL_TOOL_NAME || Boolean(preference.grant)));
}

function isMainTask(runtime: AgentRuntimeInternal): boolean {
  const type = runtime.config.taskType;
  return type !== "subagent_child" && type !== "workflow_child" && type !== "nested_workflow_child";
}

/**
 * Applies the Host's phone-control preference to an open runtime: the lock only tightens (a locked
 * conversation never unlocks here), refused tools leave the registry, and PhoneControl is
 * registered while a grant is active for a main task. Model requests read the lock per request.
 */
export function applyRuntimePhoneControl(runtime: AgentRuntimeInternal, preference: PhoneControlRuntimePreference | undefined): void {
  const locked = runtime.config.phoneControl?.localOnly === true || preference?.localOnly === true;
  runtime.config.phoneControl = locked ? { localOnly: true, ...(preference?.grant ? { grant: preference.grant } : {}) } : undefined;
  if (locked) {
    for (const name of runtime.registry.list()) if (isPhoneLocalRefusedTool(name)) runtime.registry.unregister(name);
  }
  if (locked && preference?.grant && isMainTask(runtime)) {
    runtime.registry.register(createPhoneControlToolEntry(preference.grant), { silentDuplicateWarning: true });
  } else if (runtime.registry.has(PHONE_CONTROL_TOOL_NAME)) {
    runtime.registry.unregister(PHONE_CONTROL_TOOL_NAME);
  }
  runtime.cachedTools = null;
}
