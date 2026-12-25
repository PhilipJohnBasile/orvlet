import type { TuiReadClipboardImage, TuiWriteClipboardText } from "@orvlet/tui";
import type { Logger } from "@orvlet/contracts";
import type {
  createManagedCdpBrowserRuntime,
  ManagedCdpBrowserRuntimeOptions,
} from "@orvlet/adapters/browser";
import type {
  createModelAdapter,
  createOrvletApp,
  CreateModelAdapterOptions,
  inspectOrvletSkill,
  inspectWorkspaceHookTrust,
  grantWorkspaceHookTrust,
  revokeWorkspaceHookTrustCli,
  inspectOrvletCustomCommand,
  InspectOrvletCustomCommandOptions,
  InspectOrvletSkillOptions,
  listOrvletCustomCommands,
  ListOrvletCustomCommandsOptions,
  loadOrvletCustomCommand,
  listOrvletSessions,
  listOrvletSkills,
  ListOrvletSessionsOptions,
  ListOrvletSkillsOptions,
  resolveLatestSession,
  ResolveLatestSessionOptions,
  RunOrvletProtocolAgentOptions,
  startProcessProviderRegistryRuntime,
  OrvletAppOptions,
} from "@orvlet/bootstrap";
import type { CliEnv, DotenvLoadResult, LoadCliDotenvOptions } from "./env.js";
import type { PluginsCommandOverrides } from "./plugins-command.js";
import type { CliShutdownProcess } from "./shutdown.js";
import type { resolveWorkspaceGitBranch } from "./tui-workspace-git.js";

export type BootstrapModule = typeof import("@orvlet/bootstrap");

export interface RunDependencies extends PluginsCommandOverrides {
  protocolLifecycle?: RunOrvletProtocolAgentOptions["lifecycle"];
  protocolInput?: NodeJS.ReadableStream;
  createManagedCdpBrowserRuntime?: (
    options?: ManagedCdpBrowserRuntimeOptions,
  ) => ReturnType<typeof createManagedCdpBrowserRuntime>;
  createModelAdapter?: (
    options?: CreateModelAdapterOptions,
  ) => ReturnType<typeof createModelAdapter>;
  createOrvletApp?: (
    options?: OrvletAppOptions,
  ) => Awaited<ReturnType<typeof createOrvletApp>> | ReturnType<typeof createOrvletApp>;
  /**
   * Session-event shaper for --output-format stream-json. Defaults to the
   * bootstrap module's, which is also what the protocol server uses; injectable
   * so a caller that supplies its own `createOrvletApp` (tests, embedders) can
   * still stream, since the bootstrap module is not loaded on that path.
   */
  mapSessionEvent?: BootstrapModule["mapSessionEvent"];
  cwd?: () => string;
  env?: CliEnv;
  inspectSkill?: (options: InspectOrvletSkillOptions) => ReturnType<typeof inspectOrvletSkill>;
  inspectWorkspaceHookTrust?: typeof inspectWorkspaceHookTrust;
  grantWorkspaceHookTrust?: typeof grantWorkspaceHookTrust;
  revokeWorkspaceHookTrustCli?: typeof revokeWorkspaceHookTrustCli;
  inspectCustomCommand?: (
    options: InspectOrvletCustomCommandOptions,
  ) => ReturnType<typeof inspectOrvletCustomCommand>;

  loadDotenv?: (options?: LoadCliDotenvOptions) => DotenvLoadResult;
  projectConfigPath?: string;
  listSessions?: (options: ListOrvletSessionsOptions) => ReturnType<typeof listOrvletSessions>;
  listCustomCommands?: (
    options: ListOrvletCustomCommandsOptions,
  ) => ReturnType<typeof listOrvletCustomCommands>;
  loadCustomCommand?: (
    options: InspectOrvletCustomCommandOptions,
  ) => ReturnType<typeof loadOrvletCustomCommand>;
  // headless slash The router and app facade The reservation name gate with the same judgment; default bootstrap and the
  // The injection point is only so that the single test does not need to pull the whole bootstrap The module. see prompt-command.ts.
  isReservedSlashCommandName?: BootstrapModule["isReservedOrvletSlashCommandName"];
  listSkills?: (options: ListOrvletSkillsOptions) => ReturnType<typeof listOrvletSkills>;
  logger?: Logger;
  readClipboardImage?: TuiReadClipboardImage;
  writeClipboardText?: TuiWriteClipboardText;
  readClipboardText?: import("@orvlet/tui").TuiReadClipboardText;
  /** Native macOS banners for the TUI's `macos` notification method; tests inject a fake. */
  postMacosNotification?: import("./tui-macos-notification.js").TuiMacosNotificationPoster;
  resolveLatestSession?: (
    options: ResolveLatestSessionOptions,
  ) => ReturnType<typeof resolveLatestSession>;
  /** The pull requests each listed session created (the resume picker's filter). */
  /** Test seam: which repository a session folder belongs to (default: hardened `git rev-parse`). */
  resolveSessionRepository?: (directory: string) => Promise<{ key: string; name: string } | undefined>;
  listSessionPullRequestLinks?: (options: {
    sessionIds: readonly string[];
    env?: NodeJS.ProcessEnv;
  }) => Promise<Map<string, import("@orvlet/shared/pull-request-reference").PullRequestLink[]>>;
  /** Finds the sessions that created a pull request (specs/session-pull-request-links.md). */
  findPullRequestSessions?: (options: {
    reference: import("@orvlet/shared/pull-request-reference").PullRequestReference;
    directory?: string;
    env?: NodeJS.ProcessEnv;
  }) => Promise<Array<{ session: { id: string }; link: import("@orvlet/shared/pull-request-reference").PullRequestLink }>>;
  resolveWorkspaceGitBranch?: typeof resolveWorkspaceGitBranch;
  /** Git facts for the status line's `changes` and `pr` items (specs/tui.md); tests inject a fake. */
  resolveWorkspaceGitStatus?: typeof import("./tui-workspace-git.js").resolveWorkspaceGitStatus;
  refreshResumeSession?: (sessionId: string, directory: string, env: CliEnv) => Promise<void>;

  runOrvletProtocolAgent?: (options?: RunOrvletProtocolAgentOptions) => Promise<void>;
  runTui?: typeof import("@orvlet/tui").runTui;
  /** specs/tui-v508-terminal-additions.md: injected in tests. */
  runScreenReaderTui?: typeof import("@orvlet/tui").runScreenReaderTui;
  skipUserConfig?: boolean;
  userConfigPath?: string;
  exitProcess?: (code: number) => void;
  shutdownCleanupTimeoutMs?: number;
  shutdownProcess?: CliShutdownProcess;
  startProcessProviderRegistryRuntime?: typeof startProcessProviderRegistryRuntime;
}

export type CliPermissionMode = "build" | "plan" | "edit" | "yolo" | "turbo";
export type CliRuntimeMode = CliPermissionMode | "auto";

export interface CliModeState {
  current?: CliRuntimeMode;
  override?: CliPermissionMode;
}

export interface CliTargetRequest {
  objective: string;
  replaceExisting: boolean;
}

export type ModeCapableApp = Awaited<ReturnType<typeof createOrvletApp>> & {
  getMode?: () => CliRuntimeMode;
  setMode?: (mode: CliRuntimeMode) => Promise<{ mode: CliRuntimeMode }>;
};

export interface CliResumeRequest {
  continueSession: boolean;
  resumeSessionId?: string;
}
