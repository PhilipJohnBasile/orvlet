/* oxlint-disable eslint(max-lines) -- AppSettings and the shared protocol types are one public contract between Main, the Host and the UI; splitting them would scatter the settings schema. */
import type { EmbeddedBrowserViewportPreference } from "./browser-use/command-metadata.js";
import type { BrowserLinkHostChoice, BrowserLinkRoutingMode } from "./browserLinkRouting.js";
import type { BrowserSitePermissions } from "./browserSitePermissions.js";
import type { RemoteResourcePackageSelection } from "./remoteResourcePackages.js";
import type { SshJumpHostTarget } from "./remoteTarget.js";
import type { WorkspacePurpose } from "./workspacePurpose.js";
import type { NotificationPreferences } from "./notification-preferences.js";
import type { AppearancePreferences } from "./appearance-preferences.js";
import type { QuickEntryPreset } from "./quick-entry-presets.js";
import type { OrvletEnginePreset } from "./orvlet-engine-runtime.js";
import type { NeuralSpeechEmotion, NeuralSpeechVoiceId } from "./orvlet-engine.js";
import type { GitWorkflowSettings } from "./git-workflow-settings.js";
import type { TasteProfileSettings } from "./taste-profile.js";
import type { SelectedTextAiAction } from "./selected-text-ai-actions.js";
import type { QuickQuoteSurface } from "./quick-quote.js";

// ── Domain types ──

/** A project's icon: an emoji, a coloured monogram, or a small image stored as a data URL (row 3039). */
export type ProjectIconSetting =
  | { kind: "emoji"; value: string }
  | { kind: "monogram"; color: string; text?: string }
  | { kind: "image"; dataUrl: string };

/** Per-project sidebar preferences (row 3039). Archiving only hides the project; nothing is deleted. */
export interface ProjectPrefsEntry {
  pinned?: boolean;
  archived?: boolean;
  icon?: ProjectIconSetting;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  /** The old remote server may not return it; callers should handle `false`. */
  isSymbolicLink?: boolean;
}

export interface FileStat {
  path: string;
  type: "file" | "directory";
  /** File byte count; the old remote server may not return it, and callers need to handle `undefined`. */
  size?: number;
  /** The file's last modification time; shared blocks read it and use it to detect read/write periods. */
  mtimeMs?: number;
}

/** File system change events (directory-level granularity) */
export interface FileWatchEvent {
  /** Directory route change */
  dirPath: string;
  /**
   * The full path of the change can be confirmed from the underlying watcher.
   * If the previous host or platform does not return a filename, or the same debounce window contains multiple paths, it is ignored; the caller should keep up to date.
   */
  changedPath?: string;
  /** The watcher stopped because the operating system's watch limit is exhausted; it is not retried (specs/file-watcher.md). */
  degraded?: "watch-limit";
}

export interface FileTextSlice {
  path: string;
  content: string;
  offset: number;
  bytesRead: number;
  totalBytes: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface FileMediaPreview {
  path: string;
  mediaType: string;
  dataBase64: string;
  totalBytes: number;
}

export interface FileBinaryPreview {
  path: string;
  dataBase64: string;
  totalBytes: number;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  relativePath: string;
  type: "file" | "directory";
}

export interface SystemInfo {
  homedir: string;
  platform: string;
}

/** Supported languages */
export type Locale = "zh-CN" | "en-US";

/** Interface language preference; `system` follows the current operating system language. */
export type LocalePreference = "system" | Locale;

/** Orvlet interaction behavior during continuous input */
export type OrvletInteractionBehavior = "queue" | "guide";

/** Indicates the Electron auto-update release channel. */
export type ElectronReleaseChannel = "stable" | "preview";

/** Default language */
export const DEFAULT_LOCALE: Locale = "en-US";

// ── Workspace / Tab ──

/** The only label page */
export type TabId = string;

/** Status of a single tag page */
export interface TabState {
  id: TabId;
  /** The absolute path of the workspace */
  workspacePath: string;
  /** Display name, usually the last segment of the route */
  label: string;
}

export interface SSHRemoteTargetSnapshot {
  kind: "ssh";
  host: string;
  port?: number;
  username: string;
  /** Users choose when connecting SSH config Host alias, only used for UI to show. */
  sshConfigAlias?: string;
  privateKeyPath?: string;
  resourcePackages?: RemoteResourcePackageSelection;
  /** Jump hosts in order (no secrets; hops use key files or the SSH agent). */
  jumpHosts?: SshJumpHostTarget[];
  /** Absolute folder on the remote host for new task worktrees (row 1919). */
  worktreeFolder?: string;
  /**
   * SSH The password is not written setting.json.
   * Only preserved here credentialService The key name, when restored then go to secure storage to read the real password.
   */
  passwordCredentialKey?: string;
  /**
   * Private key password will not be written setting.json.
   * Only preserved here credentialService The key name, when restored then go to secure storage to read the real password.
   */
  privateKeyPassphraseCredentialKey?: string;
}

export interface WSLRemoteTargetSnapshot {
  kind: "wsl";
  distro?: string;
  user?: string;
}

export interface DockerRemoteTargetSnapshot {
  kind: "docker";
  container: string;
}

export interface DevContainerRemoteTargetSnapshot {
  kind: "devcontainer";
  workspaceFolder: string;
  sshTarget?: SSHRemoteTargetSnapshot;
}

export type RemoteTargetSnapshot =
  | SSHRemoteTargetSnapshot
  | WSLRemoteTargetSnapshot
  | DockerRemoteTargetSnapshot
  | DevContainerRemoteTargetSnapshot;

export interface RemoteWorkspaceSessionSnapshot {
  /** remote workspace The real absolute path */
  workspacePath: string;
  /** Starting a remote connection workspace The route is only used MCP filesystem The route is rewrite. */
  localWorkspacePath?: string;
  /** remote workspace The stability key ( authority + canonicalPath). */
  workspaceIdentity?: string;
  /** Remote connection to the target can be restored */
  target: RemoteTargetSnapshot;
  /** The last successful opening workspace Time to stick */
  lastOpenedAt: number;
  /** Recent recovery/Re-connecting results */
  lastConnectionStatus: "connected" | "failed";
  /** The Last Cause of Failure: After Success */
  lastConnectionError?: string;
}

export interface LocalWorkspaceSessionEntry {
  kind: "local";
  workspacePath: string;
  /** The project shows classification; the old data is missing project, conversation Still using the real workspacePath as cwd/key. */
  workspacePurpose?: WorkspacePurpose;
}

export interface RemoteWorkspaceSessionEntry extends RemoteWorkspaceSessionSnapshot {
  kind: "remote";
}

export type PersistedWorkspaceSessionEntry =
  | LocalWorkspaceSessionEntry
  | RemoteWorkspaceSessionEntry;

// ── Process Monitor ──

/** Category of Resource Manager: Basic Services / The integrated plugins / Community Plugins */
export type ResourceUsageCategory = "base" | "builtin-plugin" | "community-plugin";

/** The basic service grouping key; the plugin grouping key is the plugin name or MCP server name */
export type ResourceUsageBaseGroupKey = "main" | "gpu" | "renderer" | "host" | "cli" | "utility" | "engine";

/** A process line in the Resource Manager ( CPU Percentage of the memory is byte) */
export interface ResourceUsageProcess {
  pid: number;
  /** The process shows the name, such as orvlet-main / orvlet-agent-orvlet-demo / node_repl */
  name: string;
  category: ResourceUsageCategory;
  groupKey: string;
  groupLabel: string;
  cpuPercent: number;
  memoryBytes: number;
  /** false The indicator is only known to the topop, the indicator is not yet taken (the indicator is —) */
  sampled: boolean;
}

/** Host External processes (external process) Agent / MCP / Terminal and so on main Combined to Fast Photo */
export type HostResourceUsageProcess = Omit<ResourceUsageProcess, "sampled">;

export type ResourceUsageGpuMemoryUnavailableReason =
  | "unsupported-platform"
  | "no-supported-device"
  | "probe-failed"
  | "device-identity-unavailable"
  | "metrics-unavailable"
  | "invalid-measurement";

/** One system GPU's memory counters. Null counters are never rendered as zero. */
export interface ResourceUsageGpuMemoryDevice {
  status: "available" | "unavailable";
  /** Stable hardware descriptor identity; null when the source cannot identify the device safely. */
  deviceId: string | null;
  model: string | null;
  coreCount: number | null;
  /** Best-effort active shared memory from the device-wide OS counter. */
  activeBytes: number | null;
  /** Best-effort driver-allocated shared memory from the device-wide OS counter. */
  allocatedBytes: number | null;
  unavailableReason: ResourceUsageGpuMemoryUnavailableReason | null;
}

/** Device-wide GPU readings included in a Resource Manager system snapshot. */
export interface ResourceUsageGpuMemorySnapshot {
  status: "available" | "partial" | "unavailable";
  sampledAt: number;
  source: "macos-agx-ioregistry-best-effort" | null;
  /** Physical RAM shared with Apple Silicon GPUs; not a GPU-only maximum or guaranteed budget. */
  sharedSystemCapacityBytes: number | null;
  unavailableReason: ResourceUsageGpuMemoryUnavailableReason | null;
  devices: ResourceUsageGpuMemoryDevice[];
}

/** The resource manager has a full image, by main The process of merger Electron Index, total system and Host Returning after sampling */
export interface ResourceUsageSnapshot {
  sampledAt: number;
  logicalCpuCount: number;
  system: {
    cpuPercent: number;
    memoryTotalBytes: number;
    memoryUsedBytes: number;
  };
  app: {
    cpuPercent: number;
    memoryBytes: number;
  };
  processes: ResourceUsageProcess[];
  /** Optional for compatibility with older snapshot providers; current Main always supplies it. */
  gpuMemory?: ResourceUsageGpuMemorySnapshot;
}

export interface AppSettings {
  recentProjects: string[]; // Latest project list, maximum reserve 10 one
  locale: Locale; // Interface language
  /**
   * The user covered short key connects (command) ID → Connecting a series, formate see shortcutCommands.ts).
   * Only stored user cover: Uncovered commands do not disappear, when reading and SHORTCUT_COMMANDS the default combination;
   * The cover of the word is replaced by the whole group (such as openCommandCenter The double default linking fails at the same time when covered).
   */
  shortcutBindings?: Record<string, string[]>;
  /**
   * Explicit appearance choice (Settings → Appearance or the theme shortcut). Absent means follow
   * the system appearance. The renderer mirrors it in localStorage to paint the first frame.
   */
  themePreference?: "system" | "orvlet-light" | "orvlet-dim" | "orvlet-dark";
  /**
   * When `themePreference` is `"system"` and the OS is in Dark appearance, resolve to Dim
   * (`orvlet-dim`) instead of Dark (`orvlet-dark`). Defaults to `false` (specs/themes.md).
   */
  preferDimForSystemDark?: boolean;
  /** Interface language preference; locale Specification of the language after the analysis of preferences main/menu/Remote control and non-browser use. */
  localePreference?: LocalePreference;
  /** Do you try to inherit the system terminal as possible? profile, shell Environment and fonts */
  terminalInheritSystemProfile?: boolean;
  /** Keep integrated terminal shells running after quit (specs/persistent-terminals.md); off by default. */
  terminalKeepRunningAfterQuit?: boolean;
  /** Longest edge an attached image is downscaled to before the model sees it (specs/image-attachment-guard.md); 1568 px unless "original" (2000 px). */
  imageAttachmentMaxEdge?: "default" | "original";
  /** Largest attached image in MB, checked before it joins the composer (specs/image-attachment-guard.md); 10 unless set (1-100). */
  imageAttachmentMaxMb?: number;
  /** Row 3193: values a project holds instead of this device's, by project key (identity, else path). */
  projectSettingOverrides?: Record<string, { imageAttachmentMaxMb?: number; titleInstructions?: string }>;
  /** Row 3144: wording the user wants in generated task titles (up to 500 characters). */
  titleInstructions?: string;
  /** Never retry a failed model request; show the failure at once (row 2385, specs/model-request-retries.md). Off by default. */
  modelRequestRetriesDisabled?: boolean;
  /** Show a terminal's recorded output above a fresh shell after a restart (specs/terminal-replay-modes.md); on unless false. */
  terminalReplayAfterRestart?: boolean;
  /** Also keep coding agents started from Orvlet running after quit (specs/herd.md); off by default. */
  herdKeepAgentsRunning?: boolean;
  /** Shell integration marks for command blocks (specs/terminal-workbench.md); on unless false. */
  terminalShellIntegration?: boolean;
  /** Named shells a new terminal tab can start (row 2486, specs/terminal-workbench.md); at most 12. */
  terminalShellProfiles?: import("./terminalShellProfiles.js").TerminalShellProfile[];
  /** Configured default interactive shell (`"default"` or validated absolute executable path; specs/terminal-runtime-upgrades.md). */
  terminalShellPreference?: import("./terminalShellPreference.js").TerminalShellPreference;
  /** Ask before closing a terminal tab or pane while a foreground child process is running; on unless false (specs/terminal-runtime-upgrades.md). */
  confirmCloseRunningTerminal?: boolean;
  /** Ask the current model for a fix when a terminal command fails (specs/terminal-workbench.md); off by default. */
  terminalSuggestFixes?: boolean;
  /** Show a recap when returning to a task that kept working (specs/session-recap.md); on unless false. */
  sessionRecapAuto?: boolean;
  /** Ten numbered prompt presets, slot 1 first; null is an empty slot (specs/prompt-presets.md). */
  promptPresets?: (string | null)[];
  /** Models hidden from and pinned in the model picker (specs/model-picker-visibility.md). */
  modelPickerVisibility?: { hidden?: Array<{ providerId: string; modelId: string }>; pinned?: Array<{ providerId: string; modelId: string }> };
  verifiedRepairMemoryEnabled?: boolean; // Remember exact-check-verified repair fixes (specs/verified-repair-memory.md); off by default.
  /** Terminal fonts covered by the user; automatic detection from the system terminal is configured for free time */
  terminalFontFamily?: string;
  /** Echo typed characters locally in SSH/mosh terminals and reconcile with the server echo; on unless false (row 2390). */
  terminalPredictiveEcho?: boolean;
  /** Font size imported from another terminal (specs/terminal-settings-import.md); 6-72. */
  terminalFontSize?: number;
  /** Colours imported from another terminal (specs/terminal-settings-import.md). */
  terminalTheme?: import("./terminal-settings-import.js").TerminalImportedThemeProfile;
  /** Tab/search bindings imported from another terminal, by terminal action. */
  terminalKeybindings?: Partial<Record<import("./terminal-settings-import.js").TerminalImportedKeyAction, string>>;
  /** HTTP/HTTPS Export agencies, for example http://127.0.0.1:7890; Start the next time. - Start the next app/agent to enter into force. */
  httpProxy?: string;
  /** The agency overturns the rules, for example localhost,127.0.0.1,.example.com; only when httpProxy Effects when existing renderer, agent/tool It is still used in a clear environment. */
  httpProxyNoProxy?: string;
  /** customized PEM Race Certificate Route; Next Start app/agent time used renderer Examination and agent NODE_EXTRA_CA_CERTS. */
  httpProxyCaCertPath?: string;
  /** A Hugging Face mirror for model file downloads (row 2464). */
  huggingFaceMirror?: string;
  /** specs/network-proxy.md: follow the macOS system proxy; off by default. */
  httpProxyFollowSystem?: boolean;
  /** specs/network-proxy.md: user-configured PAC script URL. */
  httpProxyPacUrl?: string;
  /** specs/network-proxy.md: opt-in WPAD discovery. */
  httpProxyWpad?: boolean;
  /** specs/network-proxy.md: socks5://[user:pass@]host:port. */
  httpProxySocks5?: string;
  /**
   * Settings → Model library → Models folder: where the Orvlet Engine installs downloads
   * (specs/orvlet-engine.md). Empty or absent means `{dataRoot}/models`.
   */
  orvletModelsDirectory?: string;
  /** Ordered read-only model roots; the managed download/export folder remains separate. */
  orvletModelLibraryFolders?: import("./model-library-folders.js").ModelLibraryFolder[];
  /**
   * Settings → Model library → Use for embeddings: the catalog id of the sentence encoder the
   * Orvlet Engine serves on `/v1/embeddings` (specs/orvlet-engine.md, "Embeddings"). Absent or empty
   * means none.
   */
  orvletEnginePowerMode?: "performance" | "balanced" | "quiet";
  /**
   * Settings → Model library → Engine → Metal GPU capture (specs/orvlet-engine-power-and-diagnostics.md):
   * start the Orvlet Engine with `MTL_CAPTURE_ENABLED=1` (off by default), and the folder traces go to.
   */
  orvletEngineGpuCapture?: boolean;
  orvletEngineGpuCaptureDirectory?: string;
  /** Persist eligible local-model KV cache snapshots on disk (off by default; temporary chats stay memory-only). */
  orvletAutomaticPromptCachePersistence?: boolean;
  /** Size cap of the on-disk prompt cache in GB (1 to 16). */
  orvletAutomaticPromptCacheMaxGB?: number;
  /** Absolute path of a file the engine appends one metrics JSON line per request to (specs/orvlet-engine-server-hardening.md); empty or absent is off. */
  orvletEngineMetricsFile?: string;
  /** Maximum pixels per image given to a vision model; applies to the next request while the engine runs (row 2637). */
  orvletEngineImageMaxPixels?: number;
  /** Compact the conversation and retry when a chat request exceeds the context (row 2638); off by default. */
  orvletEngineApiCompaction?: boolean;
  /** Server-run web research for API chat requests (row 2021); off by default. */
  orvletEngineApiResearch?: boolean;
  orvletEngineApiResearchProvider?: string;
  orvletEngineApiResearchEndpoint?: string;
  /** Browser origins allowed to call the local API with the key (row 2375). */
  orvletEngineTrustedOrigins?: string[];
  /** Default cap on model-origin thinking tokens for thinking requests that state no budget (row 3085); absent is no cap. */
  orvletEngineDefaultThinkingBudget?: number;
  /** Row 2765: train a small per-model draft head locally while the Mac is idle (default true; opt-out). */
  orvletEngineDraftHeadSelfTraining?: boolean;
  orvletEngineW4a8Prefill?: boolean;
  orvletEngineVisionResidency?: import("./orvlet-engine-vision-residency.js").OrvletVisionResidencyMode;
  /** Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md). */
  orvletEngineHybridAcceleration?: import("./orvlet-engine.js").OrvletHybridAccelerationPreferences;
  /**
   * Seal those snapshots with AES-256-GCM using a key kept with the macOS Keychain; without the key
   * nothing is persisted (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots"). Default off.
   */
  orvletPromptCacheEncryption?: boolean;
  /** Keep a hybrid model's float32 recurrent-state checkpoints as bfloat16, half the bytes, within tolerance of float32 (row 2531). Default off. */
  orvletRecurrentStateBF16?: boolean;
  /** Settings → Model library → Engine: row-cache size in MiB for a streamed n-gram embedding table; 0 loads the whole table (row 2533). Absent is 64 MiB. */
  orvletEnginePleRowCacheMiB?: number;
  /** Desktop notifications for memory-lease broker events (row 2699). Default on; routine events only when included. */
  orvletEngineBrokerNotifications?: boolean;
  orvletEngineBrokerNotificationsIncludeRoutine?: boolean;
  orvletEmbeddingModel?: string;
  /** Settings → Model library → Relevance: explicit local checkpoint; empty means none. */
  orvletRerankModel?: string;
  /** Settings → Model library → Text analysis: explicit local checkpoint; empty means none. */
  orvletBertTaskModel?: string;
  /** Original local T5 task checkpoint, independent of chat and BERT selections. */
  orvletT5TaskModel?: string;
  /**
   * Settings → Local models → Presets: Orvlet Engine aliases and per-model defaults
   * (specs/orvlet-engine-runtime-parity.md). Main passes them to the engine as an option.
   */
  orvletEnginePresets?: OrvletEnginePreset[];
  /**
   * Settings → Model library → Use for images: the catalog id of the image model the Orvlet Engine
   * serves on `/v1/images/generations` (specs/orvlet-engine-images.md). Absent or empty means none.
   */
  orvletImageModel?: string;
  /**
   * The browser is ignored HTTPS Certificate test errors (from signature, expiry, domain name does not match, etc.) are used for access to the internal test sites.
   * It only affects the built-in browser output and does not affect it Orvlet The back and the model API The request is defaultly closed and enters into force after reactivation.
   */
  embeddedBrowserAllowInsecureCertificates?: boolean;
  /** Human users are open Browser tab Once a sex shows preference; Agent Browser Use Not to read writing. */
  embeddedBrowserViewportPreference?: EmbeddedBrowserViewportPreference;
  /**
   * Projects (`workspaceIdentity?.trim() || workspacePath`) whose agent browser tabs use the shared
   * browser profile instead of a private profile per task (specs/browser-use.md). Main writes it.
   */
  embeddedBrowserSharedProfileProjects?: string[];
  /** Settings → Browser Use → "Use my Chrome" is on (specs/browser-use.md, "Your Chrome"). Default off. */
  browserUseChromeEnabled?: boolean;
  /**
   * Where web links from conversations open (specs/browser-use.md, "Opening links from
   * conversations"): the system browser (default) or the built-in browser with a per-host confirmation.
   */
  browserLinkRouting?: BrowserLinkRoutingMode;
  /** A link or HTML file another app hands to Orvlet (default web browser): `tab` opens it in the active task's browser panel, `task` starts a new task with it open. Absent means `tab`. */
  externalWebLinkMode?: "tab" | "task";
  /** Remembered per-host choices for `browserLinkRouting: "built-in"`, keyed by lowercased URL host. */
  browserLinkRoutingHosts?: Record<string, BrowserLinkHostChoice>;
  /**
   * Per-site Allow/Block for built-in browser permissions in the user's shared profile
   * (specs/browser-use.md, "Site permissions"). Keyed by http(s) origin.
   */
  browserSitePermissions?: BrowserSitePermissions;
  /**
   * Browser memory (specs/browser-memory.md): remember pages the user visits in the built-in
   * browser on the selected sites, for the agent's BrowserMemorySearch. Off by default.
   */
  browserMemoryEnabled?: boolean;
  /** Origins whose pages are remembered and visible to the agent (at most 200). */
  browserMemorySites?: string[];
  browserMemoryRetentionDays?: number;
  /** Chronicle, local screen memory (specs/chronicle-screen-memory.md). Off by default. */
  chronicleEnabled?: boolean;
  chronicleIntervalSeconds?: number;
  chronicleRetentionDays?: number;
  /** Apps (names or bundle ids) Chronicle never records. */
  chronicleExcludedApps?: string[];
  /** Chronicle records web browser windows too (off by default; private windows by title only). */
  chronicleRecordBrowsers?: boolean;
  /**
   * Retired: stored Computer Use composer-entry preference from earlier builds. This build ships no
   * Computer Use, so nothing reads it for behavior; it is kept so existing profiles load and round-trip unchanged.
   */
  computerUseComposerEntryHidden?: boolean;
  /** Computer Use is available to new and resumed sessions (specs/computer-use.md). Default off. */
  computerUseEnabled?: boolean;
  /** Apps Computer Use may use in every project without asking (names or bundle ids). */
  computerUseAllowedApps?: string[];
  /** Apps Computer Use may only look at, never drive (specs/computer-use.md, row 900). */
  computerUseReadOnlyApps?: string[];
  /** Apps Computer Use never uses; actions are rejected without asking (row 1784). */
  computerUseDeniedApps?: string[];
  /** Restore the apps foreground Computer Use hid when the run ends (row 1885); default true. */
  computerUseUnhideApps?: boolean;
  /** Apple data connectors turned on (`calendar`, `reminders`, `contacts`); default none. */
  appleConnectorsEnabled?: string[];
  /** Voice input language: a BCP-47 tag or "system" (specs/voice-input.md). Default "system". */
  voiceLanguage?: string;
  /** Voice input inserts punctuation when the recognizer supports it. Default on. */
  voiceInsertPunctuation?: boolean;
  /** Opt-in macOS AVAudioInputNode hardware beamforming and echo cancellation (specs/voice-input.md). Default off. */
  voiceProcessingEnabled?: boolean;
  /**
   * How dictation becomes text (specs/voice-input.md, "Transcription engine"): live on this Mac
   * (`onDevice`, default), recorded and transcribed by the Orvlet Engine after Stop, or transcribed
   * by a local `orvlet speech` ASR route (`senseVoice`, `granite-speech5`, `phonon2`, `ming3-asr`).
   */
  voiceDictationEngine?: "onDevice" | "orvletEngine" | "localWhisper" | "senseVoice" | "granite-speech5" | "phonon2" | "ming3-asr";
  /**
   * `localWhisper` (specs/voice-silero-whisper-v153-row1124.md): the absolute folder of a
   * CTranslate2 Whisper checkpoint and of a Silero VAD Core ML model (.mlmodelc), chosen by the user.
   */
  voiceWhisperModelPath?: string;
  voiceSileroVadModelPath?: string;
  /**
   * Voice conversation mode may answer ordinary tool approvals by voice ("approve"/"deny"); never
   * Full-access-class or security-sensitive ones (specs/voice-conversation.md). Default off.
   */
  voiceConversationApprovals?: boolean;
  /** Listen on this Mac for "Hey Orvlet" while Orvlet is open (specs/voice-conversation.md). Default off. */
  voiceWakeWordEnabled?: boolean;
  /** Dictation and voice-mode text drop filler words such as "um" and "uh" (specs/voice-input.md). Default on. */
  voiceRemoveFillerWords?: boolean;
  /** Hold the mouse button in any text field to dictate into it (specs/voice-hold-to-dictate-row2674.md). Default off. */
  voiceHoldToDictate?: boolean;
  /** A system-wide shortcut starts or stops voice mode in the front window (specs/voice-conversation.md). Default off. */
  voiceModeGlobalShortcutEnabled?: boolean;
  /** Electron accelerator of that shortcut; absent means the default (specs/voice-conversation.md). */
  voiceModeGlobalShortcut?: string;
  /** A system-wide shortcut dictates into the app in front (specs/global-transcription-hotkey.md). Default off. */
  globalDictationShortcutEnabled?: boolean;
  /** Electron accelerator of that shortcut; absent means `CmdOrCtrl+Alt+'`. */
  globalDictationShortcut?: string;
  /** Voice mode attaches the window in front when an utterance asks about the screen (specs/voice-screen-context.md). Default off. */
  voiceScreenContextEnabled?: boolean;
  /** Every SSH signature through Orvlet's gating agent needs Touch ID (specs/touch-id-ssh-auth.md). Default off. */
  sshTouchIdAgentEnabled?: boolean;
  /** `all` (default): every key needs Touch ID; `selected`: only `sshTouchIdAgentKeys` (specs/touch-id-ssh-auth.md, "Which keys"). */
  sshTouchIdAgentKeyScope?: "all" | "selected";
  /** Fingerprints (`SHA256:…`) of the keys that need Touch ID when the scope is `selected`. */
  sshTouchIdAgentKeys?: string[];
  /**
   * Read aloud with this Orvlet Engine voice (an Apple voice identifier from `/v1/audio/voices`);
   * absent or empty means the system voice in the window (specs/task-quick-actions.md §7).
   */
  readAloudEngineVoice?: string;
  /**
   * Pitch of the Orvlet Engine voice in Read aloud and voice mode: integer semitones from -12 to 12,
   * absent means 0 (specs/neural-voice-synthesis.md, "Settings and migration").
   */
  readAloudEnginePitch?: number;
  /** Opt-in inclusion of Apple Personal Voice in native macOS speech synthesis (specs/neural-voice-synthesis.md). Default off. */
  readAloudAllowPersonalVoice?: boolean;
  /**
   * Which voice Read aloud and voice mode speak with: `system` (absent) keeps the Apple voice path,
   * `neural` uses the downloaded neural speech model (specs/neural-voice-synthesis.md).
   */
  readAloudVoiceSource?:
    | "system"
    | "neural"
    | "kokoro"
    | "maya2"
    | "voiceProfile"
    | "designedVoice"
    | "voxcpm2"
    | "zonos2"
    | "fish-s2-pro";
  /** `kokoro`: the Kokoro voice name; absent means `af_heart` (specs/local-speech-routes.md, "Desktop"). */
  readAloudKokoroVoice?: string;
  /** `maya2`: the Maya 2 Native voice name (`Ahana` when absent) and language (`hi` when absent). */
  readAloudMaya2Voice?: string;
  readAloudMaya2Language?: "as" | "bn" | "en" | "gu" | "hi" | "kn" | "ml" | "mr" | "or" | "pa" | "ta" | "te";
  /** `voiceProfile`: the consented voice profile (`vp-<uuid>`) to speak with. */
  readAloudVoiceProfileId?: string;
  /** `designedVoice`: the designed voice (`dv-<uuid>`, row 1636) to speak with. */
  readAloudDesignedVoiceId?: string;
  /**
   * Local speech routes run by `orvlet speech` (specs/local-speech-routes.md, "Desktop"): the Python
   * with mlx-audio and the user-placed Kokoro, SenseVoice and Qwen3-TTS Base folders. Absolute paths.
   */
  localSpeechPython?: string;
  localSpeechKokoroModelPath?: string;
  localSpeechSenseVoiceModelPath?: string;
  localSpeechGraniteSpeech5ModelPath?: string;
  localSpeechPhonon2ModelPath?: string;
  localSpeechMing3AsrModelPath?: string;
  localSpeechCloneModelPath?: string;
  /** The Qwen3-TTS VoiceDesign folder that designs voices from a description (row 1636). */
  localSpeechVoiceDesignModelPath?: string;
  /** The maya-research/maya2-native folder (row 2717). */
  localSpeechMaya2ModelPath?: string;
  /** Optional root folder scanned read-only for open speech checkpoints (row 2991). */
  localSpeechModelsDirectory?: string;
  localSpeechVoxcpm2ModelPath?: string;
  localSpeechIndexTtsModelPath?: string;
  localSpeechIndexTts2ModelPath?: string;
  localSpeechZonos2ModelPath?: string;
  localSpeechFishS2ProModelPath?: string;
  /**
   * Local speech output guards (specs/local-speech-output-guards-row-2024.md): stop a silent take,
   * redraw a reply that ended in silence, came out short or jumped pitch register, and allow only
   * these bracketed delivery controls through to the model. Off when absent.
   */
  speechOutputGuardsEnabled?: boolean;
  speechOutputSilenceDbfs?: number;
  speechOutputSilenceMs?: number;
  speechOutputShortReplyRatio?: number;
  speechOutputPitchJumpSemitones?: number;
  speechOutputMaxRedraws?: number;
  speechOutputRedrawBudgetMs?: number;
  speechOutputAllowedControls?: string[];
  /** The neural speech speaker (a Qwen3-TTS voice id); absent means `ryan`. */
  readAloudNeuralVoice?: NeuralSpeechVoiceId;
  /** The neural speech style; absent means `neutral`. */
  readAloudNeuralEmotion?: NeuralSpeechEmotion;
  /** Settings → Web search (specs/web-search.md). API keys are in the credential store, not here. */
  webSearch?: {
    backend?: "searxng" | "brave" | "tavily" | "exa" | "kagi" | "duckduckgo" | "provider";
    searxngUrl?: string;
    providerId?: string;
    useProviderSearch?: boolean;
    savedKeys?: Array<"searxng" | "brave" | "tavily" | "exa" | "kagi" | "duckduckgo" | "provider">;
  };
  /** Prompt-injection warnings (specs/prompt-injection-warnings.md); absent means "warn". */
  promptInjection?: { onDetection?: "warn" | "ask" | "off" };
  /** Settings → Git: worktree preferences and commit/pull request instructions (specs/worktrees.md). */
  gitWorkflow?: GitWorkflowSettings;
  /** Row 3073: how a new task picks its provider account (specs/provider-account-switcher.md); absent means `active`. */
  providerAccountPolicy?: "active" | "most-quota";
  /** Row 3091: the local coding-taste profile (specs/taste-profile.md). */
  tasteProfile?: TasteProfileSettings;
  /** Settings → Personalization (specs/personalization.md): added to every new session's context. */
  personalization?: {
    aboutYou?: string;
    responseStyle?: "default" | "concise" | "detailed" | "custom";
    customInstructions?: string;
  };
  /** Settings → Personalization → Output style: the global default style (specs/personalization.md). */
  outputStyle?: { defaultStyleId?: string };
  /**
   * Folder models (specs/scoped-models.md): per workspace key (`workspaceIdentity || workspacePath`),
   * ordered rules from a glob to a default model and/or profile for new tasks that target it.
   */
  pathModelScopes?: Record<
    string,
    {
      rules: Array<{
        id: string;
        glob: string;
        modelSelection?: import("./model-selection.js").ModelSelection;
        profileId?: string;
        profileName?: string;
      }>;
    }
  >;
  /** Models the cycle shortcut switches between, in order (specs/scoped-models.md). */
  modelCycleList?: Array<import("./model-selection.js").ModelSelection>;
  /** Magic keywords that adjust one turn's model or reasoning (specs/magic-keywords.md). */
  magicKeywords?: import("./magic-keywords.js").MagicKeyword[];
  /** Off stops keywords from raising a message's reasoning effort (row 2476); on by default. */
  magicKeywordsReasoning?: boolean;
  /** Prompt suggestions (specs/prompt-suggestions.md): project files and connected apps on by default, next prompt off. */
  promptSuggestions?: {
    projectFiles?: boolean;
    connectedApps?: boolean;
    /** Row 1906: suggestions for the web page the browser pane shows (default on). */
    webPages?: boolean;
    nextPrompt?: boolean;
    /** Row 1664: also predict the next prompt when the task's model is a cloud provider (default off). */
    nextPromptCloud?: boolean;
  };
  /**
   * Desktop leader key (specs/keyboard-navigation.md, row 1663): `key` is a shortcut binding or
   * null (off, the default); `bindings` maps one lowercase letter or digit to a command id.
   */
  shortcutLeader?: { key?: string | null; bindings?: Record<string, string> };
  /** Default agent for new tasks (specs/agent-profiles.md); absent means Default. */
  defaultAgentProfileId?: import("./agent-profiles.js").DefaultAgentProfileSetting;
  /** Skill suggestions after long tasks (specs/skill-suggestions.md); default on, 10 tool calls. */
  skillSuggestions?: {
    enabled?: boolean;
    minToolCalls?: number;
  };
  /** Automatic archiving of the total switch of the old task has been completed */
  taskAutoArchiveEnabled?: boolean;
  /** Automatic archiving reference; allow archiving when the task is last updated earlier than the number of days */
  taskAutoArchiveOlderThanDays?: number;
  /** When there is a free-time task in the execution, the system is blocked from sleeping (manual switching, unable to prevent covers). */
  keepAwakeWhileRunning?: boolean;
  /**
   * Ask before quitting or closing the last window while agent tasks run (specs/desktop-windows.md
   * §5); on unless turned off. Temporary chats still ask in every case.
   */
  confirmQuitWhileRunning?: boolean;
  /** Quick Entry global shortcut is registered (specs/desktop-windows.md). Default off. */
  quickEntryEnabled?: boolean;
  /** Quick Entry shortcut (Electron accelerator); absent means the platform default. */
  quickEntryShortcut?: string;
  /** `/command` ask presets of the Quick Entry panel (row 2451). */
  quickEntryPresets?: QuickEntryPreset[];
  /** Appshots global shortcut is registered (specs/appshots.md). Default off. */
  appshotEnabled?: boolean;
  /** Appshots shortcut (Electron accelerator); absent means ⇧⌘2. */
  appshotShortcut?: string;
  /** Captures also attach the front window's accessibility text (specs/appshots.md, row 3151). Default off. */
  appshotIncludeAppText?: boolean;
  /** Services ▸ Send Files / Send Text to Orvlet are installed (specs/dock-file-drop.md). Default off. */
  sendToOrvletServices?: boolean;
  /** Saved prompts offered in macOS Services and run by the active workspace's selected model. */
  selectedTextAiActions?: SelectedTextAiAction[];
  /** The Orvlet surfaces whose text selection shows the quick-quote toolbar (specs/quick-quote-toolbar.md). */
  quickQuoteSurfaces?: QuickQuoteSurface[];
  /** Dock icon style (specs/dock-icon-customization.md); absent means the default icon. */
  dockIcon?: "default" | "light" | "blue" | "green" | "purple" | "orange" | "custom";
  /**
   * The wakes (epoch ms) Orvlet set with pmset after the user's Schedule wakes click, kept so they
   * can be removed after a restart (specs/scheduled-tasks.md, "Waking the Mac").
   */
  scheduledWakes?: number[];
  /** The hardware buddy over Bluetooth LE is on (specs/ble-hardware-buddy.md). Default off. */
  bleBuddyEnabled?: boolean;
  /** The Orvlet Buddy device the user connected (CoreBluetooth peripheral id). */
  bleBuddyDeviceId?: string;
  /** The companion pet overlay is shown (specs/companion-pet-overlay.md). Default off. */
  companionPetEnabled?: boolean;
  /** Navigation layout (specs/ui-redesign.md): "classic" (default) or "new". */
  uiLayout?: "classic" | "new";
  /** Which pet the overlay shows; absent means the orb. */
  companionPet?: "orb" | "cat" | "robot" | "custom";
  /** Hardware keypad shortcuts are registered (specs/hardware-keypad-adapter.md). Default off. */
  hardwareKeypadEnabled?: boolean;
  /** Keys (Electron accelerators) a keypad sends, each bound to one action. */
  hardwareKeypadBindings?: Array<{
    action:
      | "show-orvlet"
      | "new-task"
      | "quick-entry"
      | "next-attention-task"
      | "approve-pending"
      | "deny-pending"
      | "toggle-sidebar"
      | "toggle-terminal";
    accelerator: string;
  }>;
  /** The user's own document templates (specs/document-template-gallery.md). */
  documentTemplates?: Array<{ id: string; title: string; format: "docx" | "pptx" | "xlsx" | "pdf"; instructions: string }>;
  /** The desktop end of the global page shrinking archive; to be used to restore the interface shrinkings after restarting, Web/The phone is ignored. */
  desktopZoomLevel?: number;
  /** The desktop main window has recently not been maximized width and maximized state; Web/The phone is ignored. */
  desktopWindowSize?: {
    width: number;
    height: number;
    maximized: boolean;
    /** Last normal position; clamped to a connected display when restored. */
    x?: number;
    y?: number;
  };
  /** Native pop-out presentation only; task state remains with its Host. */
  desktopTaskWindows?: import("./task-window-restore.js").TaskWindowDescriptor[];
  /** New Windows restored after relaunch: key and placement only (specs/desktop-windows.md). */
  desktopMainWindows?: import("./desktop-main-windows.js").MainWindowDescriptor[];
  /** The table end Chromium Hardware accelerate switch; only at the next start main The process is in effect early Web/The phone is ignored. */
  desktopChromiumHardwareAccelerationEnabled?: boolean;
  /** macOS menu bar extra (specs/native-desktop-edges.md); off by default. */
  showInMenuBar?: boolean;
  /** Machine-local macOS desktop integration settings. */
  hapticFeedback?: boolean;
  timeSensitiveApprovalAlerts?: boolean;
  /** Show herdr agents (specs/herdr-integration.md); off by default. */
  herdrIntegration?: boolean;
  /** Herd socket API for Orvlet's terminal panes (specs/herd.md); off by default. */
  herdSocketApi?: boolean;
  /** Report-only, tokenless herdr-compatible socket next to the Herd socket (specs/herd.md); off by default. */
  herdSocketHerdrReports?: boolean;
  /** Keep the Orvlet Engine running after Orvlet quits (specs/persistent-provider-hosts.md); off by default. */
  orvletEngineKeepRunning?: boolean;
  /** Keep external ACP agents running after quit (specs/external-agents.md); off by default. */
  externalAgentsKeepRunning?: boolean;
  /** Minutes without Orvlet attached before a kept engine stops: 10, 30, 120 or 480. */
  orvletEngineKeepRunningIdleMinutes?: number;
  /** Which runtime Browse searches by default: "mlx" (default on Apple Silicon) or "gguf" (forces llama.cpp). */
  orvletModelRuntimePreference?: "mlx" | "gguf";
  /** Saved allocation cap in bytes; absent uses the Engine default. */
  orvletEngineMemoryLimitBytes?: number;
  /** Saved MLX buffer-cache cap in bytes; zero disables retained buffers. */
  orvletEngineCacheLimitBytes?: number;
  /** Saved wired admission cap in bytes; absent uses the device budget. */
  orvletEngineWiredLimitBytes?: number;
  /** Saved model-router free-memory margin in bytes (row 2544); absent or zero is off. */
  orvletEngineFreeMemoryMarginBytes?: number;
  /** First-install setup profile (row 2432); absent means chat only. */
  orvletSetupProfile?: "chat" | "chat-training";
  /** Facts saved by the adaptive first-run setup (row 3023); local only. */
  onboardingProfile?: {
    version: 1;
    savedAt: number;
    declinedSources: string[];
    facts: Array<{ id: string; label: string; value: string; source: string; edited?: boolean }>;
  };
  /** Seconds the engine keeps background responses (60 to 604800); absent means 24 hours. No UI. */
  orvletEngineBackgroundResponseTTLSeconds?: number;
  /** Link preview cards (specs/link-previews.md); absent means "off". */
  linkPreviewMode?: "off" | "allowedDomains" | "all";
  /** Domains previews may load in "allowedDomains" mode (subdomains included). */
  linkPreviewAllowedDomains?: string[];
  /** Showing a model thinking process in a message stream */
  messageStreamShowReasoning?: boolean;
  /** Transcript view a task opens with (specs/transcript-views.md); absent means "normal". */
  transcriptViewDefault?: "normal" | "verbose" | "summary" | "thinking";
  /**
   * How reasoning blocks are shown (specs/transcript-views.md, "Reasoning display"). Absent: derived
   * from messageStreamShowReasoning (on → collapsed, off → hidden).
   */
  reasoningDisplay?: "expanded" | "collapsed" | "hidden";
  // TODO(settings-schema-version): Proof that all supported upgrade routes have been implemented after this migration settings schema version, Remove this together marker, Migration function and persistence judgement.
  /** Show the default value of the model thinking process whether a single migration has been performed; only used to set the migration and not participate in the message rendering judgment. */
  messageStreamShowReasoningMigrationInitialized?: boolean;
  /** Showing in the news stream todo Rendering tools; does not affect the summary panel todo */
  messageStreamShowTodos?: boolean;
  /** Whether to call continuous read-only tools to aggregate Explore. */
  toolGroupingExploreEnabled?: boolean;
  /** Whether to reread-only Shell Tool calls together Terminal. */
  toolGroupingTerminalEnabled?: boolean;
  /** Do you keep continuous? Write/Edit/ApplyPatch Tool calls together Changes. */
  toolGroupingChangesEnabled?: boolean;
  /** Orvlet When continuing to enter in the operation, it is a line to the next round, or a guide to the next tool call after running */
  orvletInteractionBehavior?: OrvletInteractionBehavior;
  /** Use literal reference text and remove composer styling; default off. */
  composerPlainText?: boolean;
  /** With Enter sending: a multiline draft needs Cmd/Ctrl+Enter to send. Default off. */
  composerModEnterForMultiline?: boolean;
  /** Row 3194: keyboard rules as JSON text ([{ key, command, when? }]); last matching rule wins. */
  shortcutRulesText?: string;
  /** Default mode of a new @file mention: path only, contents or summary. Default path. */
  fileMentionDefaultMode?: "path" | "contents" | "summary";
  /** Typing :name: in the composer inserts the emoji and a partial shortcode lists matches; default on (row 1914). */
  composerEmojiShortcodes?: boolean;
  /** Send now while a turn runs: stop it (default) or join it, keeping running work (specs/queued-prompts.md). */
  orvletSendNowMode?: "interrupt" | "join";
  /** Agent Question five minutes without any answer to whether it is allowed to automatically continue; the failure is compatible with the old configuration. */
  askUserQuestionAutoResolutionEnabled?: boolean;
  /** Is it fully retained Model I/O; After opening, no rotation, unlimited reinstallation, no compression or cutting, the identification information will still be de-sensitive. */
  workspaceLookaside?: import("./workspace-lookaside-settings.js").WorkspaceLookasideSettings;
  modelIoFullRetentionEnabled?: boolean;
  /** Percent of the model's safe input budget before automatic compaction; 1–100, default 100. */
  autoCompactThresholdPercent?: number;
  /** What automatic compaction does at the threshold; default summarize (specs/model-context-compaction.md). */
  autoCompactStrategy?: import("./auto-compact-preferences.js").AutoCompactStrategy;
  /** Default model-tier system prompt verbosity profile (specs/compact-prompt-profiles-and-state-handoff.md, row #3280). */
  systemPromptProfile?: import("./system-prompt-profiles.js").SystemPromptProfileId;
  /** Tokens for the text of files attached to one message; absent means off. */
  attachmentTokenBudget?: number;
  /** Characters of earlier conversation handed to a newly selected AI; absent means the default. */
  contextHandoffMaxChars?: number;
  /** Compact idle long tasks before their prompt cache expires (specs/prompt-cache-idle.md); absent is off. */
  idleCacheCompaction?: import("./prompt-cache-idle.js").IdleCacheCompactionPreference;
  /** New construction or cold recovery Session Is it for Bash Injection bfs/ugrep Improved; default activation. */
  nativeSearchEnhancementsEnabled?: boolean;
  /** Show optional workspace tools and their launchers. Defaults to off. */
  experimentalWorkspaceTools?: boolean;
  /** New construction or cold recovery Session Is it activated Memory; default closed. */
  memoryEnabled?: boolean;
  /**
   * The visible Files folder where the user saves agent-generated files (specs/files-folder.md,
   * row 2517). Empty or relative means the default `~/Documents/Orvlet Files`; `~` expands.
   */
  filesFolder?: string;
  /**
   * Recall relevant project memories into each user turn (specs/memory-auto-recall.md); absent
   * means on. Applies to new tasks and tasks restored after a restart, while memory is on.
   */
  memoryAutoRecallEnabled?: boolean;
  /** Allow dynamic workflows (`/workflow`, workflow tools, the skill); default on (specs/dynamic-workflows.md). */
  dynamicWorkflowsEnabled?: boolean;
  /** Check the signed release feed automatically (specs/manual-in-app-updates.md, "Automatic check"); absent means on. */
  automaticUpdateCheckEnabled?: boolean;
  /** Minutes between automatic provider health checks (0 = only when the user presses Refresh). Row 3200. */
  providerHealthIntervalMinutes?: 0 | 5 | 15 | 30 | 60;
  /** Whether the interval also checks cloud providers (each check is a visible connection-log entry); off by default. */
  providerHealthCloudChecks?: boolean;
  /** Whether Refresh also asks the public ACP Registry for newer coding-agent versions; off by default. */
  providerUpdateChecks?: boolean;
  /** Feed selected for manual and automatic update checks; absent means Stable. */
  updateChannel?: import("./release-feed.js").UpdateFeedChannel;
  updateFeedUrl?: string;
  usageModelView?: import("./usage-model-view.js").UsageModelView;
  /** Local usage history retention window in days (WS-2E). */
  usageRetentionDays?: import("./usage-pace.js").UsageRetentionDays;
  /** Dedicated lightweight non-agent TextGenerators and purpose bindings (specs/text-generators.md, WS-2E). */
  textGenerators?: import("./text-generators.js").TextGeneratorsSettings;
  secretProviders?: import("./secret-providers.js").SecretProvider[];
  /** Per-event notification levels, sounds and Dock bounce (specs/tool-approvals.md). */
  notificationPreferences?: NotificationPreferences;
  /** Four independent transcript notices: cache misses, cache warming, compaction costs, reasoning drops (#3401). */
  transcriptNoticePreferences?: import("./transcript-notice-preferences.js").TranscriptNoticePreferences;
  /** Break reminders and app-wide quiet hours (specs/time-and-focus.md); absent means both off. */
  timeAndFocus?: import("./time-and-focus.js").TimeAndFocusPreferences;
  /** Fonts, accent, contrast and reduce motion (specs/settings-structure.md). */
  appearancePreferences?: AppearancePreferences;
  /** Ask for Touch ID (or a confirmation) before high-risk approvals; default off. */
  requireUserVerificationForHighRiskApprovals?: boolean;
  /** Require Touch ID when opening Orvlet and after local idle time (specs/desktop-app-lock-v153-row-1025.md). */
  appLockEnabled?: boolean;
  /** Idle duration before locking, in whole minutes from 1 to 60; defaults to five. */
  appLockIdleMinutes?: number;
  /** The user's trusted contact, or null after removal (specs/trusted-contact.md); stored on this Mac only. */
  trustedContact?: import("./trusted-contact.js").TrustedContact | null;
  onboardingOccupation?:
    | "office"
    | "developer"
    | "independent"
    | "infrastructure"
    | "product"
    | "design"
    | "student"
    | "creator"
    | "operations"
    | "marketing"
    | "finance"
    | "accounting"
    | "legal"
    | "other"
    | null;
  proactiveSuggestionsEnabled?: boolean;
  /** The last time closed workspace Session (includes local and remote) workspace) */
  lastWorkspaceSession?: PersistedWorkspaceSessionEntry[];
  /** Activated at the last time closed tab The Index */
  lastActiveTabIndex?: number;
  /** each of workspace The last active taskId, Open automatic recovery next time */
  lastActiveTaskByWorkspace?: Record<string, string>;
  /** Custom project display names by project identity (row 2239); presentation only. */
  projectDisplayNames?: Record<string, string>;
  /** Project pin, archive and icon by project identity (row 3039); presentation only, never deletes data. */
  projectPrefs?: Record<string, ProjectPrefsEntry>;
  /**
   * Operator cap on linked remote machines (row 3030): at most this many distinct remote
   * environments; absent means no cap. Enforced only when adding a machine. No account or plan is involved.
   */
  maxRemoteEnvironments?: number;
  /**
   * Local-first loopback preview tunnel over pinned HTTPS peer transport (specs/preview-loopback-tunnel.md).
   * Off by default; administrator managed policy (`enablePreviewTunnel: false`) overrides and kills active sockets.
   */
  enablePreviewTunnel?: boolean;
  /** Routes of the data directory (alternative) homedir), I think os.homedir(); .orvlet/v2 The back is unchanged */
  dataBaseDir?: string;
  /** Retired: there is no update client. Still parsed so existing settings stay valid; never read or written. */
  pendingPostUpdateReleaseNotes?: {
    version: string;
    title: string;
    markdown: string;
    releaseDate?: string;
    releaseNotesByLocale?: Partial<Record<Locale, { title: string; markdown: string }>>;
  };
  /** Retired preview-channel preference; parsed for compatibility, never read or written. */
  receivePreviewUpdates?: boolean;
  /** Retired auto-install preference; parsed for compatibility, never read or written. */
  autoDownloadAndInstallUpdates?: boolean;
  /** Retired skipped-update record; parsed for compatibility, never read or written. */
  skippedElectronUpdateVersions?: Partial<Record<ElectronReleaseChannel, string>>;
  /** Indicates whether first-launch setup sync has been consumed. */
  settingsSyncFirstRunPromptHandled?: boolean;
  /** True once the one-time "where settings went" banner was dismissed (specs/ui-in-context-settings.md, P6-2). */
  settingsMigrationBannerDismissed?: boolean;
  /** Retired vendor endpoint override; parsed for compatibility, never used. */
  orvletEndpointOrigin?: string;
  /**
   * Settings → Data & storage → Save prompt history (specs/history-persistence.md). `none` records
   * no accepted prompt in the agent's input history; absent means `save-all`.
   */
  historyPersistence?: "save-all" | "none";
  /**
   * Settings → Data & storage → Secure wipe on delete (specs/recoverable-deletes.md). Off (the default): deleting a
   * chat first saves it as a task bundle in the Trash. On: no Trash copy; the history is wiped
   * (specs/task-history-deletion.md).
   */
  secureWipeOnDelete?: boolean;
  /**
   * Work offline (specs/offline-mode.md): every Orvlet process refuses network traffic that leaves
   * this Mac. Read from this file by Main, the Local Host and agents.
   */
  offlineMode?: boolean;
  /** Record every outbound connection, not only refused ones (specs/offline-mode.md, "Audit log"). */
  networkAuditLog?: boolean;
  /** Custom vocabulary for speech recognition (specs/voice-input.md). Passed as contextualStrings to recognizer. */
  voiceCustomVocabulary?: string[];
  /** Selected microphone input device ID or label for speech input (specs/voice-input.md). */
  selectedMicrophone?: string;
  /** Saved recent recordings/dictation transcripts for preview or re-use into the composer. */
  voiceRecentRecordings?: Array<{
    id: string;
    timestamp: number;
    text: string;
    durationSeconds?: number;
  }>;
}
