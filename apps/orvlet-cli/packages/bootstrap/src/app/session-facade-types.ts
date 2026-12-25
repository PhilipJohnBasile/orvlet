import {
  type ConfigResult,
} from "@orvlet/adapters/config";
import type {
  AgentRuntime,
} from "@orvlet/core";
import {
  type ModelSelection,
} from "@orvlet/provider";
import {
  type ExecutionPort,
  type Logger,
  type LoggerFactory,
  type LocalSettingStorePort,
  type McpPort,
  type McpServerConfig,
  type ProjectId,
  type SessionId,
  type SessionStorePort,
  type SupportedLocale,
  type TraceContext,
  type UiLocale,
} from "@orvlet/contracts";
import type {
  ProjectMcpGate,
} from "./project-mcp-gate.js";
import type {
  ProviderRegistryModelSource,
} from "./provider-registry-model-runtime.js";
import type { ExtensionModelProviderSource } from "./extension-model-selection.js";
import {
  type ResolvedRegistrySelection,
} from "./provider-registry-selection.js";
import type {
  PrepareUserExecutionBoundary,
  OrvletApp,
} from "./types.js";

export type SessionFacade = Pick<
  OrvletApp,
  | "readBackgroundBashOutput"
  | "cancelBackgroundTask"
  | "clearTarget"
  | "close"
  | "connectMcpServer"
  | "disconnectMcpServer"
  | "readMcpAppResource"
  | "listMcpResources"
  | "generateWorkspaceText"
  | "reviewChanges"
  | "runRoomTurn"
  | "completeModelSelection"
  | "testModelConnectivity"
  | "forkFromCheckpoint"
  | "getMode"
  | "getModel"
  | "getCurrentModelOption"
  | "getModelOption"
  | "getLocale"
  | "getDefaultThoughtLevel"
  | "getThoughtLevel"
  | "getTheme"
  | "listCheckpoints"
  | "listMcpServers"
  | "readContextReportInput"
  | "readConfigProvenance"
  | "readLastModelRequest"
  | "readProviderRateLimits"
  | "warmPromptCache"
  | "runDoctorChecks"
  | "listModels"
  | "listThoughtLevels"
  | "loadSessionTranscript"
  | "readSubagents"
  | "readSubagentTranscript"
  | "readTodos"
  | "readTarget"
  | "setCustomSessionTitle"
  | "setMode"
  | "setModel"
  | "setThoughtLevel"
  | "setLocale"
  | "setTarget"
  | "updateTargetStatus"
>;

export interface CreateSessionFacadeDeps {
  /**
   * Stop the dwf run owned by the session:
   * run the service's `close()`. If absent, there is no dwf port (journal excerpt failure, test installation)
   */
  closeDynamicWorkflowRuns?: () => Promise<void>;
  closeNodeReplBrowserBroker?: () => Promise<void> | undefined;
  configResult: ConfigResult;
  configuredMcpServers: Record<string, McpServerConfig>;
  configuredDefaultModelSelection?: ModelSelection;
  executionPort: ExecutionPort;
  localSettingStore?: LocalSettingStorePort;
  logger: Logger;
  loggerFactory: LoggerFactory;
  mcpPort?: McpPort;
  ownsExecutionPort: boolean;
  ownsMcpPort: boolean;
  ownsSessionStore: boolean;
  prepareUserExecutionBoundary: PrepareUserExecutionBoundary;
  prepareResume(traceContext?: TraceContext): Promise<void>;
  projectID: ProjectId;
  providerRegistry: ProviderRegistryModelSource;
  /**
   * The allowed model providers of the task's extensions (specs/extensions-model-providers.md);
   * absent means none. Read at every call, like the registry.
   */
  extensionModelProviders?: ExtensionModelProviderSource;
  resolveUiLocale(locale: UiLocale): SupportedLocale;
  runtime: AgentRuntime;
  sessionId: SessionId;
  sessionStore: SessionStorePort;
  traceContext: TraceContext;
  /** Project MCP servers that must not start (specs/tool-approvals.md, "Project MCP servers"). */
  projectMcpGate: ProjectMcpGate;
  workingDirectory: string;
  /**
   * Repository review rules for Review changes (specs/change-review.md, "Repository review rules"),
   * read at each review so a trust decision or an edited AGENTS.md applies to the next review.
   */
  loadReviewRules?: () => Promise<import("@orvlet/shared/change-review").ChangeReviewRules>;
}

export type SessionRegistrySelection = | { owned: false }
    | {
        owned: true;
        registry: ProviderRegistryModelSource;
        selection?: ResolvedRegistrySelection;
      };
