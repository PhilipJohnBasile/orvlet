// Adapts the debug workbench service to the hover's inspector (row 2685): evaluate in the top frame, and fetch children by reference.
import type { DebugEvaluateRequest, DebugEvaluateResult, DebugVariable, DebugWorkspace } from "@orvlet/shared/debug-workbench";
import type { DebugInspector } from "./debugHover.js";

interface InspectorService {
  evaluate(request: DebugEvaluateRequest): Promise<DebugEvaluateResult>;
  variables(request: { workspace: DebugWorkspace; sessionId: string; variablesReference: number }): Promise<DebugVariable[]>;
}

export function createDebugInspector(service: InspectorService, workspace: DebugWorkspace, session: { id: string; frames: readonly { id: number }[] }): DebugInspector {
  const frame = session.frames[0];
  return {
    evaluate: async (expression) => {
      const result = await service.evaluate({ workspace, sessionId: session.id, expression, ...(frame ? { frameId: frame.id } : {}), context: "hover" });
      return { value: result.result, type: result.type, variablesReference: result.variablesReference };
    },
    children: async (reference) => {
      const list = await service.variables({ workspace, sessionId: session.id, variablesReference: reference });
      return list.map((item) => ({ name: item.name, value: item.value, type: item.type, variablesReference: item.variablesReference }));
    },
  };
}
