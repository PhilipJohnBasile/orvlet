/**
 * AG-UI 1.0 clean-room schema module (specs/ag-ui-agents.md): endpoint rule, event validation,
 * SSE framing and state-delta application. Pure — no I/O — so the Host, the agent runtime and the
 * Settings service all validate through the same code. Clean-room: written from the published
 * specification; no third-party AG-UI implementation code is used.
 */
export { validateAguiEndpoint, describeAguiEndpoint, type AguiEndpointCheck } from "./aguiEndpoint.js";
export {
  AGUI_EVENT_TYPES,
  aguiEventSchema,
  parseAguiEvent,
  type AguiEvent,
  type AguiEventOfType,
  type AguiEventParse,
  type AguiEventType,
} from "./aguiEvents.js";
export {
  AGUI_MAX_FRAME_CHARS,
  createAguiSseParser,
  type AguiSseFrame,
  type AguiSseParser,
} from "./aguiSse.js";
export { applyAguiJsonPatch, type AguiPatchResult } from "./aguiJsonPatch.js";
export {
  aguiMessageSchema,
  aguiRunAgentInputSchema,
  jsonPatchSchema,
  jsonPointerSchema,
  type AguiInterrupt,
  type AguiJsonPatchOperation,
} from "./aguiValues.js";
