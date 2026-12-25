export const SHELL_TOOL_NAMES: readonly string[] = ["shell", "bash"];
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_MAX_IMAGE_BYTES = 64 * 1024;
const MAX_MAX_IMAGE_BYTES = 50 * 1024 * 1024;

export function normalizeMaxImageBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_IMAGE_BYTES;
  return Math.min(MAX_MAX_IMAGE_BYTES, Math.max(MIN_MAX_IMAGE_BYTES, Math.floor(value)));
}

export function filterShellTools<T extends { name: string }>(tools: readonly T[], shellEnabled: boolean): T[] {
  return shellEnabled ? [...tools] : tools.filter((t) => !SHELL_TOOL_NAMES.includes(t.name.toLowerCase()));
}

export function imageExceedsCap(byteLength: number, maxImageBytes: unknown): boolean {
  return byteLength > normalizeMaxImageBytes(maxImageBytes);
}
