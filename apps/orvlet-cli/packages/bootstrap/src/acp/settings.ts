// User-level ACP settings (`~/.orvlet/cli/acp.json`, specs/acp.md). Read-only here: the file is never
// written by the ACP server. A missing file means the defaults; an unreadable or invalid file is
// reported and also reads as the defaults, which never allow Full access.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const ACP_SETTINGS_PATH_SEGMENTS = [".orvlet", "cli", "acp.json"] as const;

const acpSettingsFileSchema = z.strictObject({
  version: z.literal(1),
  allowClientFullAccess: z.boolean().optional(),
  permissionTimeoutSeconds: z.number().int().min(10).max(86_400).optional(),
});

export interface AcpSettings {
  allowClientFullAccess: boolean;
  permissionTimeoutMs: number;
}

export const DEFAULT_ACP_SETTINGS: AcpSettings = Object.freeze({
  allowClientFullAccess: false,
  permissionTimeoutMs: 600_000,
});

export function resolveAcpSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ...ACP_SETTINGS_PATH_SEGMENTS);
}

export type AcpSettingsReader = () => Promise<AcpSettings>;

export function createAcpSettingsReader(input: {
  filePath: string;
  onInvalid?: (message: string) => void;
  read?: (path: string) => Promise<string>;
}): AcpSettingsReader {
  const read = input.read ?? ((path: string) => readFile(path, "utf8"));
  return async () => {
    let text: string;
    try {
      text = await read(input.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        input.onInvalid?.(`The ACP settings file could not be read (${input.filePath}).`);
      return DEFAULT_ACP_SETTINGS;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      input.onInvalid?.(`The ACP settings file is not valid JSON (${input.filePath}).`);
      return DEFAULT_ACP_SETTINGS;
    }
    const parsed = acpSettingsFileSchema.safeParse(json);
    if (!parsed.success) {
      input.onInvalid?.(
        `The ACP settings file is invalid (${input.filePath}): ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
          .join("; ")}. Defaults are used.`,
      );
      return DEFAULT_ACP_SETTINGS;
    }
    return {
      allowClientFullAccess: parsed.data.allowClientFullAccess ?? false,
      permissionTimeoutMs:
        (parsed.data.permissionTimeoutSeconds ?? DEFAULT_ACP_SETTINGS.permissionTimeoutMs / 1000) *
        1000,
    };
  };
}
