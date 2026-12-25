// Bootstrap public API surface.

export * from "./app/create-app.js";
export type {
  ListOrvletSessionsOptions,
  PromptInput,
  ResolveLatestSessionOptions,
  ResumeOptions,
  RunOrvletProtocolAgentOptions,
  SendInputOptions,
  SendInputResult,
  SetLocaleResult,
  SteerTurnOptions,
  SubmitPromptOptions,
  UserPromptInput,
  OrvletApp,
  OrvletAppOptions,
  OrvletModelOption,
} from "./app/types.js";

export { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
export type { ProcessProviderRegistryRuntimeOptions } from "./app/process-provider-registry-runtime.js";
export {
  inspectOrvletCustomCommand,
  listOrvletCustomCommands,
  loadOrvletCustomCommand,
} from "./custom-commands.js";
export type {
  InspectOrvletCustomCommandOptions,
  ListOrvletCustomCommandsOptions,
  OrvletCustomCommandInspection,
} from "./custom-commands.js";
export { createModelAdapter } from "./model-factory.js";
export type { CreateModelAdapterOptions } from "./model-factory.js";
export {
  createOrvletPluginEvaluationSnapshot,
  addOrvletPluginMarketplace,
  getOrvletPluginsOverview,
  installOrvletMarketplacePlugin,
  listOrvletPlugins,
  removeOrvletPluginMarketplace,
  restoreDefaultOrvletPluginMarketplaces,
  resolveOrvletPlugins,
  setOrvletPluginEnabled,
  pruneOrvletPluginDependencies,
  uninstallOrvletMarketplacePlugin,
  updateOrvletMarketplacePlugin,
  updateOrvletPluginMarketplace,
  validateOrvletPluginPath,
} from "./plugins.js";
export type {
  OrvletPluginEvaluationSnapshot,
  AddOrvletMarketplaceOptions,
  InstallOrvletMarketplacePluginOptions,
  ListOrvletPluginsOptions,
  RemoveOrvletMarketplaceOptions,
  ResolveOrvletPluginsOptions,
  SetOrvletPluginEnabledOptions,
  SetOrvletPluginEnabledResult,
  UninstallOrvletMarketplacePluginOptions,
  UpdateOrvletMarketplaceOptions,
  UpdateOrvletMarketplacePluginOptions,
  ValidateOrvletPluginPathOptions,
  OrvletAvailablePluginData,
  OrvletInstalledPluginData,
  OrvletMarketplaceSummaryData,
  OrvletMarketplaceUpdateData,
  OrvletPluginInstallData,
  OrvletPluginUpdateData,
  OrvletPluginsOverviewData,
} from "./plugins.js";
// `orvlet plugins create` (specs/plugin-creator.md).
export { createOrvletPluginScaffold, PluginScaffoldError } from "./plugin-scaffold.js";
export type {
  CreateOrvletPluginScaffoldOptions,
  OrvletPluginScaffoldResult,
} from "./plugin-scaffold.js";
export { runOrvletProtocolAgent } from "./orvlet-protocol-entrypoint.js";
// `orvlet acp`: Agent Client Protocol server for editors (specs/acp.md).
export { runOrvletAcpAgent, parseAcpModelFlag, completeModelFlag } from "./acp/entrypoint.js";
// Evaluations engine for `orvlet eval` (specs/evaluations.md).
export * from "./evals/index.js";
export { resolveTemporarySessionStorageRoot as resolveCliStorageRoot } from "./orvlet-protocol/temporary-sessions.js";
// Main-agent profiles for headless prompts and evaluations (specs/agent-profiles.md).
export {
  resolveAgentProfileStorageRoot,
  resolveRequestedAgentProfile,
} from "./orvlet-protocol/session-agent-profile.js";
export type {
  AcpListenerFactory,
  AcpListenerHandle,
  AcpListenerHost,
  RunOrvletAcpAgentOptions,
} from "./acp/entrypoint.js";
export { ACP_LISTEN_MAX_CONNECTIONS, ACP_LISTEN_MAX_IN_FLIGHT } from "./acp/entrypoint.js";
// Local socket transport credentials of `orvlet acp --listen` (specs/client-protocol-extensions.md).
export {
  loadAcpListenSecret,
  mintAcpBearerToken,
  resolveAcpListenSecretPath,
  verifyAcpToken,
} from "./acp/listener-auth.js";
// Exposed for the CLI's --output-format stream-json: it needs the same event
// shape the protocol server emits, rather than inventing a second one.
export type { SessionTranscriptMessage, SessionTranscriptPart } from "./session-transcript.js";
export { refreshOrvletCursorImport } from "./cursor-import-refresh.js";
export { findSessionsForPullRequest, listOrvletSessions, listSessionPullRequestLinks, resolveLatestSession } from "./sessions.js";
export type { SessionPullRequestMatch } from "./sessions.js";
export { TurnMeter, tokenBudgetReminder, type CapReason, type TurnCaps, type TurnUsage } from "./acp/turn-meter.js";
export {
  catalogRequestSchema,
  runSessionCatalogCommand,
  SessionCatalogError,
  SESSION_TAG_PATTERN,
  type CatalogMessage,
  type CatalogRequest,
  type CatalogSession,
} from "./session-catalog.js";
export {
  importOrvletTaskBundle,
  readOrvletContinuationDigest,
  readOrvletSession,
  readOrvletSessionLiveOwners,
  readOrvletUsageStats,
  setOrvletSessionArchived,
  deleteOrvletSession,
  type ImportOrvletTaskBundleResult,
} from "./cli-task-store.js";
export { testLocalProjectPermissionRules } from "./permission-rules-cli.js";
export { readLocalSessionConversation, type LocalSessionConversation } from "./local-session-conversation.js";
export { listLocalAuditLog, verifyLocalAuditLog, verifyTaskBundleReceiptFile } from "./audit-log-cli.js";
export type { TestLocalProjectPermissionRulesOptions } from "./permission-rules-cli.js";
export { inspectOrvletSkill, listOrvletSkills } from "./skills.js";
export type {
  InspectOrvletSkillOptions,
  ListOrvletSkillsOptions,
  OrvletSkillInspection,
} from "./skills.js";
export { mapSessionEvent } from "./orvlet-protocol/session-mapper.js";
// Exposed for the CLI's headless slash routing: it must decide "is this a real
// custom command?" with the *same* reserved-name gate the app facade's
// customCommandPromptResolver applies, or the two disagree and a reserved name
// reaches the model as literal prompt text. See prompt-command.ts.
export { isReservedOrvletSlashCommandName } from "./slash-command-surface.js";
export {
  grantWorkspaceHookTrust,
  inspectWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
} from "./workspace-hook-trust-cli.js";
export type {
  WorkspaceHookTrustCliItem,
  WorkspaceHookTrustCliStatus,
  WorkspaceHookTrustCliTarget,
} from "./workspace-hook-trust-cli.js";
// The offline extension test harness (specs/extension-test-harness.md).
export {
  formatExtensionTestReport,
  runExtensionTests,
  type ExtensionTestCaseResult,
  type ExtensionTestReport,
} from "./extensions/test-harness.js";
