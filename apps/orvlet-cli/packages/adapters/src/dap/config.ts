// `dap.json` files: user entries may add adapters; project entries may only disable them
// (specs/debugging.md "Configuration file").

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isRecord } from "../lsp/jsonrpc.js";

export type DapConfigSource = "user" | "project";

const DapAdapterEntrySchema = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    transport: z.enum(["stdio", "tcp"]).optional(),
    env: z.record(z.string(), z.string()).optional(),
    extensions: z.array(z.string().min(1)).optional(),
    acceptsDirectory: z.boolean().optional(),
    launchDefaults: z.record(z.string(), z.unknown()).optional(),
    attachDefaults: z.record(z.string(), z.unknown()).optional(),
    disabled: z.boolean().optional(),
  })
  .strict();
export type DapAdapterEntry = z.infer<typeof DapAdapterEntrySchema>;

export interface DapConfigLayer {
  source: DapConfigSource;
  adapters: Record<string, DapAdapterEntry>;
}

export interface DapConfigReadResult {
  layer?: DapConfigLayer;
  warnings: string[];
}

const MAX_CONFIG_BYTES = 256 * 1024;
const PROJECT_ALLOWED_FIELDS = new Set(["disabled"]);
const ADAPTER_NAME = /^[A-Za-z0-9._-]{1,64}$/u;

export function projectDapConfigPath(workspaceRoot: string): string {
  return join(workspaceRoot, ".orvlet", "dap.json");
}

/** Reads a user or project `dap.json`. A missing file yields no layer and no warning. */
export async function readDapConfigFile(path: string, source: DapConfigSource): Promise<DapConfigReadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { warnings: [] };
    return { warnings: [`${path}: ${(error as Error).message}`] };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) {
    return { warnings: [`${path}: the file is larger than 256 KiB and was ignored`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { warnings: [`${path}: invalid JSON (${(error as Error).message})`] };
  }
  if (!isRecord(parsed)) return { warnings: [`${path}: expected a JSON object`] };
  return parseDapConfig(parsed, source, path);
}

export function parseDapConfig(
  value: Record<string, unknown>,
  source: DapConfigSource,
  origin: string,
): DapConfigReadResult {
  const warnings: string[] = [];
  const map = isRecord(value.adapters) ? value.adapters : value;
  const adapters: Record<string, DapAdapterEntry> = {};
  for (const [name, raw] of Object.entries(map)) {
    if (name === "$schema") continue;
    if (!ADAPTER_NAME.test(name)) {
      warnings.push(`${origin}: adapter name "${name}" is not allowed (letters, digits, . _ - only)`);
      continue;
    }
    if (!isRecord(raw)) {
      warnings.push(`${origin}: adapter ${name} must be an object`);
      continue;
    }
    let candidate: Record<string, unknown> = raw;
    if (source === "project") {
      const ignored = Object.keys(raw).filter((key) => !PROJECT_ALLOWED_FIELDS.has(key));
      if (ignored.length > 0) {
        warnings.push(
          `${origin}: adapter ${name}: project files may only set "disabled"; ignored ${ignored.join(", ")}`,
        );
      }
      candidate = Object.fromEntries(Object.entries(raw).filter(([key]) => PROJECT_ALLOWED_FIELDS.has(key)));
    }
    const result = DapAdapterEntrySchema.safeParse(candidate);
    if (!result.success) {
      const issue = result.error.issues[0];
      warnings.push(`${origin}: adapter ${name}: ${issue?.path.join(".") || "entry"} ${issue?.message ?? "is invalid"}`);
      continue;
    }
    adapters[name] = result.data;
  }
  return { layer: { source, adapters }, warnings };
}
