/**
 * Normalization of Electron `percentCPUUsage` to whole-machine values.
 *
 * The Resource Manager UI shows whole-machine CPU; on macOS Chromium already reports whole-machine values.
 */

export function normalizeElectronCpuToMachinePercent(cpu: number | null | undefined): number {
  return typeof cpu === "number" && Number.isFinite(cpu) ? cpu : 0;
}
