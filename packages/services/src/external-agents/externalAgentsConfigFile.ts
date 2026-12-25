// Atomic, locked persistence helpers for external-agents.json.
// Split from externalAgentService.ts to keep file I/O mechanics isolated from service orchestration.
import { readFile } from "node:fs/promises";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  externalAgentsConfigSchema,
  type ExternalAgentCompactionSettings,
} from "@orvlet/shared/external-agents";

export interface RawExternalAgentsConfig {
  version: 1;
  agents: unknown[];
  mcpTools?: unknown;
  compactionSettings?: Record<string, ExternalAgentCompactionSettings>;
  opencodeServers?: unknown;
  [key: string]: unknown;
}

export async function readRawExternalAgentsConfig(path: string): Promise<RawExternalAgentsConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, agents: [] };
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON; fix or remove it first (${error instanceof Error ? error.message : String(error)}).`);
  }
  const config = externalAgentsConfigSchema.safeParse(parsed);
  if (!config.success) {
    throw new Error(`${path} is not a valid external agents file; fix or remove it first.`);
  }
  return config.data as RawExternalAgentsConfig;
}

export function rawExternalAgentEntryId(value: unknown): string | undefined {
  return typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string"
    ? (value as { id: string }).id
    : undefined;
}

export async function mutateExternalAgentsConfig(
  path: string,
  change: (raw: RawExternalAgentsConfig) => RawExternalAgentsConfig | Promise<RawExternalAgentsConfig>,
): Promise<void> {
  await withFileLock(path, async () => {
    const raw = await readRawExternalAgentsConfig(path);
    const next = await change(raw);
    await atomicWritePrivateTextFile(path, `${JSON.stringify(next, null, 2)}\n`);
  });
}
