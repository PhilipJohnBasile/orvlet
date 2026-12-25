import { installRuntimeCoreMethods } from "./install-runtime-core-methods.js";
import { installRuntimeTurnMethods } from "./install-runtime-turn-methods.js";

type AgentRuntimeConstructor = { prototype: object };

export function installAgentRuntimeMethods(ctor: AgentRuntimeConstructor): void {
  const proto = ctor.prototype as Record<string, unknown>;
  installRuntimeCoreMethods(proto);
  installRuntimeTurnMethods(proto);
}
