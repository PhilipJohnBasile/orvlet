export {
  resolveEffectiveBashShellSelection,
  SelectedShellUnavailableError,
  userConfiguredShellSelection,
} from "./bash-shell-provider.js";
export {
  applyResolvedShellCommandForTest,
  buildExecutionEnv,
  resolveExecutionCommand,
  setResolvedShellLoginMode,
} from "./execution-command.js";
export type { ResolvedSpawnCommand } from "./execution-command.js";
export { COMMAND_SANDBOX_ENV, wrapSpawnCommandWithSandbox } from "./command-sandbox-spawn.js";
export type { NodeExecutionAdapterOptions } from "./execution-adapter-types.js";
export { createNodeExecutionAdapter, NodeExecutionAdapter } from "./node-execution-adapter.js";
export { decodeExecutionOutputBuffer } from "./outputEncoding.js";
export { withTaskCommandSandboxPolicy } from "./task-sandbox-port.js";
