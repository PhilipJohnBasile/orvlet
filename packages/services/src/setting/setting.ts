import type { AppSettings, AppSettingsPatch } from "@orvlet/shared";
import type {
  OrvletEngineMtpPresetWinnerRequest, OrvletEngineMtpPresetWinnerResult,
  OrvletEngineTopologyPresetWinnerRequest, OrvletEngineTopologyPresetWinnerResult,
} from "@orvlet/shared/orvlet-engine";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/** The state of the settings file this service reads (specs/standalone-desktop.md, "Network policy"). */
export interface SettingsFileStatus {
  /** True when the file exists but could not be read or parsed; reads then use defaults and writes are refused. */
  unreadable: boolean;
  filePath: string;
  /** The copy saved beside an unparsable file; absent when no copy was made. */
  backupPath?: string;
}

export interface ISettingService {
  get(): Promise<AppSettings>;
  update(patch: AppSettingsPatch): Promise<void>;
  /** Atomic target-only MTP winner update; unavailable owners refuse the UI action. */
  applyOrvletEngineMtpWinner?(request: OrvletEngineMtpPresetWinnerRequest): Promise<OrvletEngineMtpPresetWinnerResult>;
  cancelOrvletEngineMtpWinner?(operationId: string): Promise<boolean>;
  /** Atomic target-only GGUF layer map Apply or Restore previous (row 1275). */
  applyOrvletEngineTopologyWinner?(request: OrvletEngineTopologyPresetWinnerRequest): Promise<OrvletEngineTopologyPresetWinnerResult>;
  cancelOrvletEngineTopologyWinner?(operationId: string): Promise<boolean>;
  /** Change the data base directory: copy data from old → new location, then persist the setting. */
  updateDataBaseDir(newDir: string | undefined): Promise<void>;
  ensureDefaultProject(homedir: string): Promise<{ path: string; created: boolean }>;
  getManagedSettings(): Promise<Partial<AppSettings>>;
  getManagedPolicyFilePath(): string | undefined;
  /** Whether the settings file is unreadable, so callers can fail closed instead of trusting defaults. */
  getSettingsFileStatus?(): Promise<SettingsFileStatus>;
}

export const ISettingService = createServiceDescriptor<ISettingService>(ServiceChannels.Setting);
