import { homedir } from "node:os";
import type { SystemInfo } from "@orvlet/shared";
import type { ISystemService } from "./system.js";
import { createCommandSandboxSettingsAccess } from "./commandSandboxSettings.js";
import { createSandboxCertificateAuthorityAccess } from "./sandboxCertificateAuthority.js";
import { createProjectFoldersSettingsAccess } from "./projectFoldersSettings.js";
import { createTaskFolderHostAccess } from "../workspace/taskFolderHostAccess.js";
import { createFolderTrustSettingsAccess } from "./folderTrustSettings.js";
import { createAutoFormatSettingsAccess } from "./autoFormatSettings.js";
import { createApprovalReviewerSettingsAccess } from "./approvalReviewerSettings.js";
import { createBrowserAgentPermissionsAccess } from "./browserAgentPermissions.js";
import { createExtensionAllowlistAccess } from "./extensionAllowlistSettings.js";
import { createNetworkAuditAccess } from "./networkAudit.js";
import { createRestrictedProfileAccess } from "./restrictedProfileSettings.js";
import { createAgeBandAccess } from "./ageBandSettings.js";
import { createSipCallAccess } from "./sipCallAccess.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

const sipLogger = createServiceLogger("sipCall");
import { createMotionGenerationAccess } from "./motionGenerationAccess.js";
import { createOtlpExportAccess, type OtlpExportCredentialStore } from "./otlpExport.js";
import {
  createCliProxyHubAccess,
  type CliProxyHubCredentialStore,
} from "./cliproxyHub.js";
import { runHostDoctorChecks, type HostDoctorDependencies } from "./doctorChecks.js";
import { createDoctorRepairService, type DoctorRepairDependencies } from "./doctorRepairs.js";
import { createSecurityHookService, type SecurityHookDependencies } from "./securityHook.js";
import { listSafeModeConfiguredItems } from "./safeModeItems.js";
import type { LocalFileSearchService } from "../local-search/localFileSearchService.js";

interface CreateSystemServiceOptions {
  /** specs/multi-folder-projects.md: a Host serving a window on another machine refuses layout approval. */
  taskFolderLayoutApprovalAuthority?: "local-host" | "remote-host";
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Test seam for the command sandbox settings file. */
  commandSandboxSettingsPath?: string;
  /** Test seam for the folder trust file. */
  folderTrustPath?: string;
  /** Test seam for the format-after-edits settings file. */
  autoFormatSettingsPath?: string;
  /** Test seam for the approval reviewer settings file. */
  approvalReviewerSettingsPath?: string;
  /** Test seam: the browser permissions file (row 1806). */
  browserAgentPermissionsPath?: string;
  /** Test seam for the extension allowlist file. */
  extensionAllowlistPath?: string;
  /** Test seams for the project folders file and the home folder its rules protect. */
  projectFoldersPath?: string;
  projectFoldersHomeDir?: string;
  /** Host services `/doctor` reads; absent checks report "not available" (specs/context-and-doctor.md). */
  doctor?: Omit<HostDoctorDependencies, "getCommandSandbox" | "platform" | "env">;
  /** Doctor repairs (specs/doctor-repairs.md); the checks are this service's own. */
  doctorRepairs?: Omit<DoctorRepairDependencies, "runChecks">;
  /** The project's pre-commit security hook through the bundled CLI (specs/security-gate.md). */
  securityHook?: SecurityHookDependencies;
  /** Local file search of this Host (specs/local-file-search.md). */
  localSearch?: LocalFileSearchService;
  /** Test seam for the SIP shared secret; in production it comes from ORVLET_SIP_SHARED_SECRET. */
  sipSharedSecret?: string;
  /** Test seam for the user-placed motion model manifest. */
  motionManifestPath?: string;
  /** Optional user-owned OTLP/HTTP export (row 3129); absent when the Host has no credential store. */
  otlpExport?: {
    credentialStore: OtlpExportCredentialStore;
    settingsPath: string;
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
  };
  /** Optional user-run CLIProxyAPI hub limits source (row 3120); absent without a credential store. */
  cliProxyHub?: {
    credentialStore: CliProxyHubCredentialStore;
    settingsPath: string;
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
  };
  /** Test seams for the sandbox certificate authority (row 2710). */
  sandboxCaDirectory?: string;
  sandboxCaKeychainPath?: string;
}

export function createSystemService(options: CreateSystemServiceOptions = {}): ISystemService {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const commandSandbox = createCommandSandboxSettingsAccess({
    env,
    platform,
    ...(options.commandSandboxSettingsPath
      ? { settingsPath: options.commandSandboxSettingsPath }
      : {}),
  });

  const approvalReviewer = createApprovalReviewerSettingsAccess({
    env,
    ...(options.approvalReviewerSettingsPath
      ? { settingsPath: options.approvalReviewerSettingsPath }
      : {}),
  });

  const browserAgentPermissions = createBrowserAgentPermissionsAccess({
    env,
    ...(options.browserAgentPermissionsPath ? { settingsPath: options.browserAgentPermissionsPath } : {}),
  });

  const autoFormat = createAutoFormatSettingsAccess({
    env,
    ...(options.autoFormatSettingsPath ? { settingsPath: options.autoFormatSettingsPath } : {}),
  });

  const ageBand = createAgeBandAccess({ env });
  const sipCall = createSipCallAccess({
    env,
    log: (message) => sipLogger.info(undefined, message),
    ...(options.sipSharedSecret !== undefined ? { sharedSecret: options.sipSharedSecret } : {}),
  });
  const motionGeneration = createMotionGenerationAccess({
    env,
    ...(options.motionManifestPath ? { manifestPath: options.motionManifestPath } : {}),
  });
  const otlpExport = options.otlpExport
    ? createOtlpExportAccess({
        credentialStore: options.otlpExport.credentialStore,
        settingsPath: options.otlpExport.settingsPath,
        ...(options.otlpExport.fetch ? { fetch: options.otlpExport.fetch } : {}),
        ...(options.otlpExport.timeoutMs ? { timeoutMs: options.otlpExport.timeoutMs } : {}),
      })
    : undefined;
  const cliProxyHub = options.cliProxyHub
    ? createCliProxyHubAccess({
        credentialStore: options.cliProxyHub.credentialStore,
        settingsPath: options.cliProxyHub.settingsPath,
        ...(options.cliProxyHub.fetch ? { fetch: options.cliProxyHub.fetch } : {}),
        ...(options.cliProxyHub.timeoutMs ? { timeoutMs: options.cliProxyHub.timeoutMs } : {}),
      })
    : undefined;

  const sandboxCertificateAuthority = createSandboxCertificateAuthorityAccess({
    env,
    platform,
    ...(options.sandboxCaDirectory ? { directory: options.sandboxCaDirectory } : {}),
    ...(options.sandboxCaKeychainPath ? { keychainPath: options.sandboxCaKeychainPath } : {}),
  });
  const networkAudit = createNetworkAuditAccess({ env });
  const restrictedProfile = createRestrictedProfileAccess({ env, platform });
  const extensionAllowlist = createExtensionAllowlistAccess({
    env,
    ...(options.extensionAllowlistPath ? { settingsPath: options.extensionAllowlistPath } : {}),
  });

  const projectFolders = createProjectFoldersSettingsAccess({
    env,
    ...(options.projectFoldersPath ? { settingsPath: options.projectFoldersPath } : {}),
    ...(options.projectFoldersHomeDir ? { homeDir: options.projectFoldersHomeDir } : {}),
  });

  const folderTrust = createFolderTrustSettingsAccess({
    env,
    ...(options.folderTrustPath ? { settingsPath: options.folderTrustPath } : {}),
  });

  const runDoctor = (request: { workspacePath?: string; workspaceIdentity?: string }) =>
    runHostDoctorChecks(
      {
        ...options.doctor,
        platform,
        env,
        getCommandSandbox: (sandboxRequest) =>
          commandSandbox.get({
            ...(sandboxRequest.workspacePath ? { workspacePath: sandboxRequest.workspacePath } : {}),
            ...(sandboxRequest.workspaceIdentity
              ? { workspaceIdentity: sandboxRequest.workspaceIdentity }
              : {}),
          }),
      },
      request,
    );
  const securityHook = options.securityHook ? createSecurityHookService(options.securityHook) : undefined;
  const doctorRepairs = options.doctorRepairs
    ? createDoctorRepairService({ ...options.doctorRepairs, runChecks: runDoctor })
    : undefined;

  return {
    async info(): Promise<SystemInfo> {
      return { homedir: homedir(), platform: process.platform };
    },

    async getCommandSandboxSettings(request) {
      return commandSandbox.get(request);
    },

    async setCommandSandboxSettings(update) {
      return commandSandbox.set(update);
    },

    async getSandboxCertificateAuthority() {
      return sandboxCertificateAuthority.getStatus();
    },

    async installSandboxCertificateAuthority() {
      return sandboxCertificateAuthority.install();
    },

    async rotateSandboxCertificateAuthority() {
      return sandboxCertificateAuthority.rotate();
    },

    async removeSandboxCertificateTrust() {
      return sandboxCertificateAuthority.remove();
    },

    async getAutoFormatSettings(request) {
      return autoFormat.get(request);
    },

    async setAutoFormatSettings(update) {
      return autoFormat.set(update);
    },

    async getProjectFolders(request) {
      return projectFolders.get(request);
    },

    async setProjectFolders(update) {
      return projectFolders.set(update);
    },

    // Coordinated multi-repository task folders (specs/multi-folder-projects.md, row 3289).
    ...createTaskFolderHostAccess(
      options.taskFolderLayoutApprovalAuthority ? { layoutApprovalAuthority: options.taskFolderLayoutApprovalAuthority } : {},
    ),

    async getFolderTrust(request) {
      return folderTrust.get(request);
    },

    async setFolderTrust(update) {
      return folderTrust.set(update);
    },

    ...(options.localSearch
      ? {
          getLocalSearchStatus: () => options.localSearch!.getLocalSearchStatus(),
          setLocalSearchSettings: (settings) => options.localSearch!.setLocalSearchSettings(settings),
          reindexLocalSearch: () => options.localSearch!.reindexLocalSearch(),
          deleteLocalSearchIndex: () => options.localSearch!.deleteLocalSearchIndex(),
          searchLocalFiles: (request) => options.localSearch!.searchLocalFiles(request),
        }
      : {}),
    ...(doctorRepairs
      ? {
          analyzeDoctorReport: (request) => doctorRepairs.analyzeDoctorReport(request),
          applyDoctorRepair: (request) => doctorRepairs.applyDoctorRepair(request),
          undoDoctorRepair: (request) => doctorRepairs.undoDoctorRepair(request),
          listDoctorRepairs: () => doctorRepairs.listDoctorRepairs(),
        }
      : {}),

    ...(securityHook
      ? {
          getSecurityHookStatus: (request) => securityHook.getSecurityHookStatus(request),
          installSecurityHook: (request) => securityHook.installSecurityHook(request),
          removeSecurityHook: (request) => securityHook.removeSecurityHook(request),
        }
      : {}),

    async listSafeModeConfiguredItems(request) {
      return listSafeModeConfiguredItems({ env, ...(request?.workspacePath ? { workspacePath: request.workspacePath } : {}) });
    },

    async runDoctorChecks(request) {
      return runDoctor(request);
    },

    async getApprovalReviewerSettings() {
      return approvalReviewer.get();
    },

    async setApprovalReviewerSettings(update) {
      return approvalReviewer.set(update);
    },

    async scanApprovalReviewerEnvironment(params) {
      const workspacePath = params.workspacePath.trim();
      if (!workspacePath) throw new Error("Open a project first; the setup scans the open project.");
      const scan = await approvalReviewer.scanEnvironment(workspacePath, {
        ...(params.workspaceIdentity?.trim() ? { workspaceIdentity: params.workspaceIdentity } : {}),
        trustedFolders: [workspacePath],
        ...(params.allowedCommands?.length ? { allowedCommands: params.allowedCommands.slice(0, 50) } : {}),
      });
      return { workspaceKey: scan.workspaceKey, draftedNotes: scan.draftedNotes };
    },

    async getBrowserAgentPermissions() {
      return browserAgentPermissions.get();
    },

    async setBrowserAgentPermissions(update) {
      return browserAgentPermissions.set(update);
    },

    async getExtensionAllowlist() {
      return extensionAllowlist.get();
    },

    async setExtensionAllowlist(update) {
      return extensionAllowlist.set(update);
    },

    async getNetworkAudit(request) {
      return networkAudit.read(request);
    },

    async getRestrictedProfile() {
      return restrictedProfile.get();
    },

    async changeRestrictedProfile(request) {
      return restrictedProfile.change(request);
    },

    async getAgeBand() {
      return ageBand.get();
    },

    async declareAgeBand(band) {
      return ageBand.declare(band);
    },

    async removeAgeBand() {
      return ageBand.remove();
    },

    async getAgeGate(minimumBand) {
      return ageBand.gate(minimumBand);
    },

    async getSipCallState() {
      return sipCall.view();
    },

    async ingestSipMessage(request) {
      return sipCall.ingest(request.message, request.signature);
    },

    async sipLocalDecision(request) {
      return sipCall.decide(request.decision, request.transferTarget);
    },

    async connectSip(config) {
      return sipCall.connect(config);
    },

    async disconnectSip() {
      return sipCall.disconnect();
    },

    async getMotionGenerationAvailability() {
      return motionGeneration.availability();
    },

    async generateMotionBvh(request) {
      return motionGeneration.generate(request.prompt, request.durationSeconds);
    },

    ...(otlpExport
      ? {
          getOtlpExportSettings: () => otlpExport.view(),
          saveOtlpExportSettings: (update: Parameters<typeof otlpExport.save>[0]) => otlpExport.save(update),
          testOtlpExportEndpoint: (request: { endpointId: string }) => otlpExport.test(request.endpointId),
          exportOtlpDiagnostics: (request: { usage: unknown }) => otlpExport.exportDiagnostics(request.usage),
        }
      : {}),
    ...(cliProxyHub
      ? {
          getCliProxyHubSettings: () => cliProxyHub.view(),
          saveCliProxyHubSettings: (update: Parameters<typeof cliProxyHub.save>[0]) =>
            cliProxyHub.save(update),
          removeCliProxyHubSettings: () => cliProxyHub.remove(),
          readCliProxyHubLimits: () => cliProxyHub.readLimits(),
        }
      : {}),
  };
}
