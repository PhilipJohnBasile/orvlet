import type { NetworkAuditView } from "@orvlet/shared/offline-mode";
import type { RestrictedProfileView } from "@orvlet/shared/restricted-profile-change";
import type {
  SystemInfo,
} from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import type {
  CommandSandboxSettingsRequest,
  CommandSandboxSettingsUpdate,
  CommandSandboxSettingsView,
} from "@orvlet/shared/command-sandbox";
import type {
  ApprovalReviewerSettingsUpdate,
  ApprovalReviewerSettingsView,
} from "@orvlet/shared/approval-reviewer";
import type {
  FolderTrustRequest,
  FolderTrustUpdate,
  FolderTrustView,
} from "@orvlet/shared/folder-trust";
import type {
  AutoFormatSettingsRequest,
  AutoFormatSettingsUpdate,
  AutoFormatSettingsView,
} from "@orvlet/shared/auto-format";
import type { DoctorReport } from "@orvlet/shared/session-diagnostics";
import type { DoctorRepairAnalysis, DoctorRepairEntry } from "@orvlet/shared/doctor-repairs";
import type {
  SecurityHookChange,
  SecurityHookInstallRequest,
  SecurityHookRequest,
  SecurityHookStatus,
} from "@orvlet/shared/security-hook";
import type { SafeModeConfiguredItems } from "@orvlet/shared/safe-mode";
import type { LocalSearchResponse, LocalSearchSettings, LocalSearchStatus } from "@orvlet/shared/local-file-search";
import type { AgeBand, AgeBandView, AgeGateResult } from "@orvlet/shared/age-band";
import type {
  OtlpExportResult,
  OtlpExportSettingsUpdate,
  OtlpExportSettingsView,
  OtlpExportTestResult,
} from "@orvlet/shared/otlp-export";
import type {
  CliProxyHubReadResult,
  CliProxyHubSettingsUpdate,
  CliProxyHubSettingsView,
} from "@orvlet/shared/cliproxy-hub";
import type { SipApplyResult } from "@orvlet/shared/sip-call-control";
import type { GeneratedMotionBvh, MotionSurfaceAvailability } from "./motionGenerationAccess.js";
import type { SipCallView, SipConnectorConfig, SipLocalDecision } from "./sipCallAccess.js";
import type { ExtensionAllowlist, ExtensionAllowlistView } from "@orvlet/shared";
import type {
  ProjectFoldersRequest,
  ProjectFoldersUpdate,
  ProjectFoldersView,
} from "@orvlet/shared/project-folders";
import type { BrowserAgentPermissions, BrowserAgentPermissionsView } from "@orvlet/shared/browser-agent-permissions";
import type {
  SandboxCertificateAuthorityChange,
  SandboxCertificateAuthorityStatus,
} from "@orvlet/shared/sandbox-ca";
import type {
  TaskFolderAttachRequest,
  TaskFolderCreateRequest,
  TaskFolderLayoutApproveRequest,
  TaskFolderLayoutRunView,
  TaskFolderProjectUpdate,
  TaskFolderProjectView,
  TaskFolderRemoveRequest,
  TaskFolderRemoveResult,
  TaskFolderRewindRequest,
  TaskFolderTarget,
  TaskFolderTaskTarget,
} from "@orvlet/shared/task-folder-view";
import type {
  RestoreMissingTaskFolderWorktreesResult,
  TaskFolderManifest,
  TaskFolderRewindResult,
} from "@orvlet/shared/task-folders";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISystemService {
  info(): Promise<SystemInfo>;
  /**
   * Command sandbox settings of the agent on this host (specs/command-sandbox.md). Optional so
   * older hosts without the feature stay compatible; the UI shows "not available" then.
   */
  getCommandSandboxSettings?(request: CommandSandboxSettingsRequest): Promise<CommandSandboxSettingsView>;
  setCommandSandboxSettings?(update: CommandSandboxSettingsUpdate): Promise<CommandSandboxSettingsView>;
  /**
   * The sandbox's certificate authority (specs/command-sandbox.md, "Sandbox certificate authority";
   * row 2710). Optional so older hosts hide the card.
   */
  getSandboxCertificateAuthority?(): Promise<SandboxCertificateAuthorityStatus>;
  installSandboxCertificateAuthority?(): Promise<SandboxCertificateAuthorityChange>;
  rotateSandboxCertificateAuthority?(): Promise<SandboxCertificateAuthorityChange>;
  removeSandboxCertificateTrust?(): Promise<SandboxCertificateAuthorityChange>;
  /** Approval reviewer settings of the agent on this host (specs/approval-reviewer.md). Optional. */
  getApprovalReviewerSettings?(): Promise<ApprovalReviewerSettingsView>;
  setApprovalReviewerSettings?(update: ApprovalReviewerSettingsUpdate): Promise<ApprovalReviewerSettingsView>;
  /** The agent's browser permissions on this host (Browse, Download, Upload; specs/browser-use.md, row 1806). Optional. */
  getBrowserAgentPermissions?(): Promise<BrowserAgentPermissionsView>;
  setBrowserAgentPermissions?(update: BrowserAgentPermissions): Promise<BrowserAgentPermissionsView>;
  /**
   * Row 1701 one-minute setup: a read-only, model-free scan of the project on this host that drafts
   * reviewer environment notes (specs/approval-reviewer.md). Nothing is saved.
   */
  scanApprovalReviewerEnvironment?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    allowedCommands?: string[];
  }): Promise<{ workspaceKey: string; draftedNotes: string }>;
  /**
   * Folder trust on the host that runs the agent for the workspace (specs/tool-approvals.md,
   * "Folder trust"). Optional so older hosts stay compatible; the UI then does not prompt.
   */
  /**
   * "Format after edits" for a project on the host that runs its agent (specs/auto-format.md).
   * Optional so older hosts stay compatible; the UI then does not show the switch.
   */
  getAutoFormatSettings?(request: AutoFormatSettingsRequest): Promise<AutoFormatSettingsView>;
  setAutoFormatSettings?(update: AutoFormatSettingsUpdate): Promise<AutoFormatSettingsView>;
  getFolderTrust?(request: FolderTrustRequest): Promise<FolderTrustView>;
  /**
   * Additional folders of a project on the host that runs its agent
   * (specs/multi-folder-projects.md). Optional so older hosts stay compatible; the UI then says
   * the host does not support them.
   */
  getProjectFolders?(request: ProjectFoldersRequest): Promise<ProjectFoldersView>;
  setProjectFolders?(update: ProjectFoldersUpdate): Promise<ProjectFoldersView>;
  /**
   * Coordinated multi-repository task folders of a project on the Host that owns it
   * (specs/multi-folder-projects.md, "Desktop wiring"). Requests are validated on the Host.
   * Optional so older hosts hide the Git pane's Task folders section.
   */
  getTaskFolders?(request: TaskFolderTarget): Promise<TaskFolderProjectView>;
  updateTaskFolderProject?(update: TaskFolderProjectUpdate): Promise<TaskFolderProjectView>;
  createTaskFolder?(request: TaskFolderCreateRequest): Promise<TaskFolderManifest & { layout?: TaskFolderLayoutRunView }>;
  attachTaskFolderRepository?(request: TaskFolderAttachRequest): Promise<TaskFolderManifest>;
  restoreTaskFolder?(request: TaskFolderTaskTarget): Promise<RestoreMissingTaskFolderWorktreesResult>;
  rewindTaskFolder?(request: TaskFolderRewindRequest): Promise<TaskFolderRewindResult>;
  /** Owner-selected only: refused unless `confirm: true`; dirty members and every branch are kept. */
  removeTaskFolder?(request: TaskFolderRemoveRequest): Promise<TaskFolderRemoveResult>;
  /** Approves exactly the shown custom worktree layout (commandHash, confirm: true). */
  approveTaskFolderLayout?(request: TaskFolderLayoutApproveRequest): Promise<TaskFolderProjectView>;
  revokeTaskFolderLayout?(request: TaskFolderTarget): Promise<TaskFolderProjectView>;
  setFolderTrust?(update: FolderTrustUpdate): Promise<FolderTrustView>;
  /**
   * `/doctor` (specs/context-and-doctor.md): local checks of this Host's setup with fixes. Runs
   * only when asked; uploads nothing. Optional so hosts without it show "not available".
   */
  runDoctorChecks?(request: { workspacePath?: string; workspaceIdentity?: string }): Promise<DoctorReport>;
  /**
   * Doctor repairs (specs/doctor-repairs.md): the selected model chooses among the closed repair
   * catalog; the user applies and undoes. Optional so older hosts hide Analyse.
   */
  analyzeDoctorReport?(request: { workspacePath?: string; workspaceIdentity?: string }): Promise<DoctorRepairAnalysis>;
  applyDoctorRepair?(request: { workspacePath?: string; workspaceIdentity?: string; repair: string; target: string }): Promise<DoctorRepairEntry>;
  undoDoctorRepair?(request: { entryId: string }): Promise<DoctorRepairEntry>;
  listDoctorRepairs?(): Promise<DoctorRepairEntry[]>;
  /**
   * The project's pre-commit security hook (specs/security-gate.md, "Pre-commit hook", desktop):
   * the bundled `orvlet security hook` command run in the project folder. Optional so older hosts
   * hide the card.
   */
  /**
   * Safe mode (specs/safe-mode.md, "Banner"): the MCP servers and hooks configured in the user's and
   * the project's Orvlet config files, which a safe-mode run does not start or run. Read only.
   */
  listSafeModeConfiguredItems?(request: { workspacePath?: string }): Promise<SafeModeConfiguredItems>;
  getSecurityHookStatus?(request: SecurityHookRequest): Promise<SecurityHookStatus>;
  installSecurityHook?(request: SecurityHookInstallRequest): Promise<SecurityHookChange>;
  removeSecurityHook?(request: SecurityHookRequest): Promise<SecurityHookChange>;
  /**
   * Local file search (specs/local-file-search.md): opt-in folders on this Mac searched by name,
   * text or meaning. Optional so hosts without it hide the dialog.
   */
  getLocalSearchStatus?(): Promise<LocalSearchStatus>;
  setLocalSearchSettings?(settings: LocalSearchSettings): Promise<LocalSearchStatus>;
  reindexLocalSearch?(): Promise<LocalSearchStatus>;
  deleteLocalSearchIndex?(): Promise<LocalSearchStatus>;
  searchLocalFiles?(request: { query: string; limit?: number }): Promise<LocalSearchResponse>;
  /**
   * The extension allowlist of this host (specs/extension-allowlist.md). Optional so older hosts
   * stay compatible; the UI then does not show the allowlist card.
   */
  getExtensionAllowlist?(): Promise<ExtensionAllowlistView>;
  /**
   * The outbound connection audit log of this Mac (specs/offline-mode.md). Optional so older hosts
   * stay compatible; the UI then does not show the log.
   */
  getNetworkAudit?(request: { limit?: number }): Promise<NetworkAuditView>;
  /**
   * The restricted profile of this Mac (specs/restricted-profile.md). Optional so older hosts stay
   * compatible; the UI then does not show the profile.
   */
  getRestrictedProfile?(): Promise<RestrictedProfileView>;
  /** Turns the profile on or off, adds, removes or prunes exceptions, or undoes the last change. */
  changeRestrictedProfile?(request: unknown): Promise<RestrictedProfileView>;
  setExtensionAllowlist?(update: Omit<ExtensionAllowlist, "version">): Promise<ExtensionAllowlistView>;
  /**
   * The optional self-declared age band of this Mac (specs/age-band-row1530.md). Optional so older
   * hosts stay compatible; the UI then does not show the age band group.
   */
  getAgeBand?(): Promise<AgeBandView>;
  declareAgeBand?(band: AgeBand): Promise<AgeBandView>;
  removeAgeBand?(): Promise<AgeBandView>;
  /** The named age-sensitive gate: `unset` with no declaration, never an inferred band. */
  getAgeGate?(minimumBand: AgeBand): Promise<AgeGateResult>;
  /**
   * SIP call control on this Host (specs/sip-call-control-row1536.md). Optional so older hosts stay
   * compatible; the UI then does not show call state. No listener is ever started silently.
   */
  getSipCallState?(): Promise<SipCallView>;
  ingestSipMessage?(request: { message: string; signature: string }): Promise<SipApplyResult>;
  sipLocalDecision?(request: { decision: SipLocalDecision; transferTarget?: string }): Promise<SipApplyResult>;
  /** Registers the user's own SIP account through the Host's connector (UDP or TCP). */
  connectSip?(config: SipConnectorConfig): Promise<SipCallView>;
  /** Unregisters and closes the connector. */
  disconnectSip?(): Promise<SipCallView>;
  /**
   * Text-to-motion from a user-placed model (specs/motion-generation-row1454.md). Optional so older
   * hosts stay compatible; the UI then does not show the motion surface.
   */
  getMotionGenerationAvailability?(): Promise<MotionSurfaceAvailability>;
  generateMotionBvh?(request: { prompt: string; durationSeconds: number }): Promise<GeneratedMotionBvh>;
  /**
   * Optional user-owned OTLP/HTTP export (specs/task-run-trace-export.md, "Optional OTLP HTTP
   * export"; row 3129). Off by default. Optional so older hosts hide the section.
   */
  getOtlpExportSettings?(): Promise<OtlpExportSettingsView>;
  saveOtlpExportSettings?(update: OtlpExportSettingsUpdate): Promise<OtlpExportSettingsView>;
  testOtlpExportEndpoint?(request: { endpointId: string }): Promise<OtlpExportTestResult>;
  exportOtlpDiagnostics?(request: { usage: unknown }): Promise<OtlpExportResult>;
  /**
   * Optional user-run CLIProxyAPI hub as a read-only limits source
   * (specs/cliproxy-hub-row3120.md; row 3120). Off by default; a read happens only on Connect or
   * Refresh. Optional so older hosts hide the section.
   */
  getCliProxyHubSettings?(): Promise<CliProxyHubSettingsView>;
  saveCliProxyHubSettings?(update: CliProxyHubSettingsUpdate): Promise<CliProxyHubSettingsView>;
  removeCliProxyHubSettings?(): Promise<CliProxyHubSettingsView>;
  readCliProxyHubLimits?(): Promise<CliProxyHubReadResult>;
}

export type { GeneratedMotionBvh, MotionSurfaceAvailability, SipCallView, SipConnectorConfig, SipLocalDecision };

export const ISystemService = createServiceDescriptor<ISystemService>(ServiceChannels.System);
