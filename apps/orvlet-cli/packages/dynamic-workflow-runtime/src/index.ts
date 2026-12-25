/**
 * `@orvlet/dynamic-workflow-runtime`: the sandbox harness.
 *
 * Exposes the harness input, line-protocol types, input file rendering and teardown to the outside world (`renderChildEntry` /
 * `writeChildEntryFile`, so tests and tooling can create input files resembling production), as well as the subprocess export `childMain`.
 * The SEA hidden command (`__orvlet-dwf-child`) no longer imports this package: the entry file calls `childMain`, and the command only
 * `import()`s the file and then calls `start`.
 */

export { runWorkflowScript, type RunWorkflowOptions, type DriverFactory } from "./harness.js";
export {
  childMain,
  renderChildEntry,
  type ChildMainDeps,
  type ChildReadlineInterface,
  type ChildVmModule,
} from "./child-source.js";
export {
  childEntryFileName,
  fallbackWorkflowRunsDir,
  workflowRunsDir,
  writeChildEntryFile,
  type ChildEntryFile,
  type HarnessWarning,
  type WriteChildEntryFileInput,
} from "./child-entry-file.js";
export {
  type ChildMessage,
  type ChildPayload,
  type CompleteMessage,
  type CreateActorMessage,
  type EventMessage,
  type ParentMessage,
  type RequestMessage,
  type ResponseMessage,
  type WireError,
} from "./protocol.js";
