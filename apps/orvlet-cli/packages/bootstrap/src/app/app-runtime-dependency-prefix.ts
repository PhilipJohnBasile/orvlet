import { createTurnWorktreeTreePort } from "../orvlet-protocol/turn-worktree-tree-port.js";
import { createInMemorySessionEventStore } from "@orvlet/adapters/storage";
import { createFormatterPort, createGitCheckpointSettings } from "@orvlet/adapters/format";
import { checkpointTaskState } from "./git-checkpoint-task-state.js";
import { externalAgentHandoffPrivacy } from "./external-agent-handoff-privacy.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppRuntimeDependencyPrefix(ports: AppConstructionAccessors) {
  const externalAgent = ports.externalAgent();
  const options = ports.options();
  const workflowConcurrencyGovernor = ports.workflowConcurrencyGovernor();
  const sessionStore = ports.sessionStore();
  const sessionMailboxPort = ports.sessionMailboxPort();
  const logger = ports.logger();
  const executionPort = ports.executionPort();
  const workspaceHookRuntimeSecurity = ports.workspaceHookRuntimeSecurity();
  const browserControlPort = ports.browserControlPort();
  const fileSystemPort = ports.fileSystemPort();
  const httpClientPort = ports.httpClientPort();
  const imageProcessorPort = ports.imageProcessorPort();
  const pdfDocumentPort = ports.pdfDocumentPort();
  const videoProcessorPort = ports.videoProcessorPort();
  const lspLease = ports.lspLease();
  return {
    ...(externalAgent ? { externalAgent } : {}),
    // The hand-over to an external agent is masked like a cloud request (specs/external-agents.md).
    externalAgentHandoffPrivacy: () => externalAgentHandoffPrivacy(options.providerRegistry.getView()),
    // The model of the main agent requested the governor observer: Release it immediately, but let the controller see it 429 / and success.
    modelRequestAdmission: workflowConcurrencyGovernor.observer(),
    eventStore: options.eventStore ?? createInMemorySessionEventStore(),
    sessionStore,
    sessionMailboxPort,
    ...(options.sdkHooks?.length ? { sdkHooks: options.sdkHooks } : {}),
    logger,
    executionPort,
    workspaceHookAdmission: workspaceHookRuntimeSecurity?.admission,
    workspaceHookSnapshot: workspaceHookRuntimeSecurity?.snapshot,
    browserControlPort,
    computerUsePort: options.computerUsePort,
    phoneControlPort: options.phoneControlPort,
    fileSystemPort,
    httpClientPort,
    imageProcessorPort,
    pdfDocumentPort,
    videoProcessorPort,
    lspPort: lspLease,
    // Format after edits: off unless the user turned it on for this project (specs/auto-format.md).
    formatterPort: createFormatterPort({ env: options.env ?? process.env }),
    // Worktree trees at turn start and end, so a turn's receipt includes shell-made edits.
    // Git step checkpoints (row 3408) live in Orvlet's own store; Settings can turn them off, and a
    // background sweep removes expired and orphaned ones.
    turnWorktreeTreePort: createTurnWorktreeTreePort({
      checkpointsEnabled: createGitCheckpointSettings({ env: options.env ?? process.env }).enabled,
      taskState: (segment) => checkpointTaskState(sessionStore, segment),
      sweep: true,
    }),
  };
}
