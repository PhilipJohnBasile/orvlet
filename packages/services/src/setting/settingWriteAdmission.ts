import type { AppSettings, AppSettingsPatch } from "@orvlet/shared";
import type { ISettingService } from "./setting.js";

/** Local Main/Host admission; callbacks never cross the Setting RPC interface. */
export interface SettingsWriteAdmission {
  current(): boolean;
  accepts?(settings: AppSettings): boolean;
  verify?(): Promise<boolean>;
}
type AdmittedWriter = (patch: AppSettingsPatch, admission: SettingsWriteAdmission) => Promise<void>;
const writers = new WeakMap<ISettingService, AdmittedWriter>();
export function registerAdmittedSettingsWriter(
  service: ISettingService,
  writer: AdmittedWriter,
): void {
  writers.set(service, writer);
}
export async function updateSettingsWithAdmission(
  service: ISettingService,
  patch: AppSettingsPatch,
  admission: SettingsWriteAdmission,
): Promise<void> {
  const write = writers.get(service);
  if (!write) throw new Error("The local settings owner does not support admitted writes.");
  await write(patch, admission);
}
