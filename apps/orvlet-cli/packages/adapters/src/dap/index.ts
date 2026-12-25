// Debug Adapter Protocol support for the Debug tool (specs/debugging.md).

export { DebugSessionManager, DEFAULT_IDLE_TIMEOUT_MS } from "./manager.js";
export type { DebugSessionManagerOptions } from "./manager.js";
export { detectDebugAdapters } from "./detect.js";
export type { DetectDebugAdaptersOptions } from "./detect.js";
export type { DapAdapterSpec } from "./adapters.js";
