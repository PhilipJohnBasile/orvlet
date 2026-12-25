import type { JsonSchema, DebugToolPort, LspToolPort, FormatterPort, MobileDevicePort, RemoteExecPort, SandboxEnvPort, AccountConnectorPort, StructuralSearchPort } from "@orvlet/contracts";
import type { AgentProfile } from "../../subagent/profile.js";
import type { ComputerUseToolPolicy } from "./computer-use.js";
import type { BashTimeoutPolicy } from "../bash-timeout-policy.js";

export interface RegisterBuiltInToolsOptions {
  bashTimeoutPolicy?: BashTimeoutPolicy;
  includeSkill?: boolean;
  includeAgent?: boolean;
  includeSendMessage?: boolean;
  includeRespondToCoordinator?: boolean;
  includeSubmitResult?: boolean;
  /** Register `submit_output` for caller-requested structured turn outputs (specs/typed-turn-outputs.md). */
  includeSubmitOutput?: boolean;
  /**
   * when present submit_result using typed The registration statement (`{ result: <schema> }`, strict Qualifications) for the dwf mono
   * Sub-agent; absence is general statement. only in includeSubmitResult It makes sense in real time.
   */
  submitResultSchema?: JsonSchema;
  /** actor The upgrade channel; the door and includeSubmitResult The same amount (injected) WorkflowEscalatePort It is registered). */
  includeEscalate?: boolean;
  includeWorkflow?: boolean;
  includeAutomation?: boolean;
  /** SearchSessions needs a Host task index behind a session search port (specs/session-search.md). */
  includeSessionSearch?: boolean;
  /** ReviewCommentResolve needs the owning Host behind a review comment port (specs/review-feedback.md). */
  includeReviewCommentResolve?: boolean;
  /** KnowledgeSearch needs a Host that holds knowledge collections (specs/knowledge-collections.md). */
  includeKnowledgeSearch?: boolean;
  /** CreateMotion / EditMotion / ReadMotion need the Host that owns the task (specs/editable-motion.md). */
  includeMotion?: boolean;
  /** CodeMap needs a Host that holds code maps of local projects (specs/code-map.md). */
  includeCodeMap?: boolean;
  /** EngineBuild needs a Host that owns engine-build runs (specs/agent-built-inference-engines.md). */
  includeEngineBuild?: boolean;
  /** ExportGoogleWorkspace needs a Host that holds the Google sign-in (specs/google-docs-slides-export.md). */
  includeGoogleWorkspaceExport?: boolean;
  /** ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit need that Host too (specs/google-workspace-in-place-edit.md). */
  includeGoogleWorkspaceEdit?: boolean;
  /** GenerateImage needs a Host with an Orvlet Engine and a chosen image model (specs/orvlet-engine-images.md). */
  includeGenerateImage?: boolean;
  /** GenerateMedia needs a Host that owns media jobs with engine routes (specs/media-creation-jobs.md). */
  includeGenerateMedia?: boolean;
  /** UserTerminalRead needs a Host that shares its integrated terminals (specs/interactive-terminals.md). */
  includeUserTerminal?: boolean;
  /** AskAdvisor: main sessions only; offered per step only while an advisor is set (specs/advisor-model.md). */
  includeAskAdvisor?: boolean;
  includeModelCouncil?: boolean;
  includeAsyncQuestions?: boolean;
  /** AnswerCard: only the desktop renders answer cards (specs/intelligent-answers.md). */
  includeAnswerCard?: boolean;
  /** MarkChapter: only main sessions of a protocol Host show chapters (specs/session-chapters.md). */
  includeSessionChapters?: boolean;
  /** SuggestTask / DismissSuggestedTask need a Host that stores suggestions (specs/suggested-tasks.md). */
  includeSuggestedTasks?: boolean;
  /** App control tools need the Host that runs this main task (specs/app-control-tools.md). */
  includeAppControl?: boolean;
  /**
   * Dynamic work flowing gray door.**Only obviously false
   * Just down** DYNAMIC_WORKFLOW_TOOL_NAMES: The absence of representatives calls not to participate in the gray ( TUI, headless,
   * workflow_child), They must retain all the tools; fail-closed The lack of value lies in the contract service
   * appRuntimePreferences, Not on this level.
   */
  includeDynamicWorkflow?: boolean;
  /** node_repl (js)Closed by official browser-use Plugins are activated. */
  includeNodeRepl?: boolean;
  /** RunCode needs a separate Node runtime to start (not the single-file CLI executable). */
  includeRunCode?: boolean;
  /** browser-use Explanation and agent.browsers Injected by official browser-use Additional + The host browser bridge jointly activated. */
  includeBrowserUse?: boolean;
  /** Registers the Computer Use tools with this session policy (specs/computer-use.md). */
  computerUse?: ComputerUseToolPolicy;
  /** Language servers (specs/lsp.md): registers the lsp_* tools and adds post-edit diagnostics to Edit/Write. */
  lsp?: LspToolPort;
  /**
   * Structural search engine (specs/patch-and-structural-edit-tools.md): registers ast_grep and
   * ast_edit; absent when the native engine could not be loaded on this host.
   */
  structuralSearch?: StructuralSearchPort;
  /** Format after edits (specs/auto-format.md): wraps Edit/Write; the port reads the per-project opt-in. */
  formatter?: FormatterPort;
  /** Interactive terminals (specs/interactive-terminals.md): the execution port supports PTY sessions. */
  includeInteractiveTerminals?: boolean;
  /** Debug adapters (specs/debugging.md): registers the Debug tool; pass it only when an adapter was detected. */
  debug?: DebugToolPort;
  /** Simulators and emulators (specs/device-tools.md): registers IosSimulator/AndroidEmulator for detected tools. */
  mobileDevices?: MobileDevicePort;
  /** An active Allow this chat grant (row 1706): registers PhoneControl. */
  phoneControl?: import("@orvlet/shared/phone-control").PhoneControlGrantView;
  /** Runner environments the user registered (specs/remote-exec-environments.md): registers RemoteExec. */
  remoteExec?: RemoteExecPort;
  /** Sandbox environments approved for tasks (specs/portable-sandbox-environments.md): registers SandboxEnv. */
  sandboxEnv?: SandboxEnvPort;
  /** Connected accounts of this project (specs/account-connectors.md): registers AccountRead and AccountWrite. */
  accountConnector?: AccountConnectorPort;
  embeddedSearchEnabled?: boolean;
  agentProfiles?: readonly AgentProfile[];
  /** Built-in subagents the user turned off; kept out of the Agent/Task tool description. */
  disabledBuiltInAgents?: readonly string[];
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  silentDuplicateWarnings?: boolean;
}
