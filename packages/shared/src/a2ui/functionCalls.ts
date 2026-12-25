// v1.0 `callRendererFunction` (specs/a2ui-surfaces.md): only local pure functions are answered. The
// response is computed, never transmitted. Pure: no I/O, network or DOM.
import { A2UI_V1_BASIC_CATALOG_ID, type A2uiFunctionResponse, type A2uiSurface } from "./types.js";
import { A2UI_FUNCTIONS, isA2uiRecord, resolveA2uiDynamic, type A2uiJson } from "./values.js";

const PURE = new Set<string>(A2UI_FUNCTIONS);

export function answerRendererFunction(body: Record<string, unknown>, surfaces: ReadonlyMap<string, A2uiSurface>): A2uiFunctionResponse {
  const functionCallId = typeof body.functionCallId === "string" ? body.functionCallId.slice(0, 128) : "";
  const reject = (code: "INVALID_FUNCTION_CALL" | "EXECUTION_ERROR", message: string): A2uiFunctionResponse => ({ functionCallId, error: { code, message } });
  const name = typeof body.call === "string" ? body.call : "";
  if (body.catalogId !== A2UI_V1_BASIC_CATALOG_ID)
    return reject("INVALID_FUNCTION_CALL", "The catalog is not one Orvlet has registered; only the v1.0 basic catalog is.");
  let model: A2uiJson | undefined = {};
  if (typeof body.surfaceId === "string") {
    const surface = surfaces.get(body.surfaceId);
    if (!surface) return reject("INVALID_FUNCTION_CALL", `No active surface ${JSON.stringify(body.surfaceId.slice(0, 128))}.`);
    model = surface.dataModel;
  }
  if (name === "openUrl") return reject("INVALID_FUNCTION_CALL", "Function 'openUrl' cannot be called by an agent.");
  if (name === "@index") return reject("EXECUTION_ERROR", "'@index' is only available inside a list template.");
  if (!PURE.has(name)) return reject("INVALID_FUNCTION_CALL", `Function ${JSON.stringify(name.slice(0, 64))} is not a local pure function of the basic catalog.`);
  const value = resolveA2uiDynamic({ call: name, args: isA2uiRecord(body.args) ? body.args : {} }, { model, base: [] });
  return value === undefined ? reject("EXECUTION_ERROR", `Function '${name}' produced no result for these arguments.`) : { functionCallId, value };
}
