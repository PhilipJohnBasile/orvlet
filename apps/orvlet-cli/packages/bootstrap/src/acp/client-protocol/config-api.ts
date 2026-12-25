// Effective config read and atomic config writes through the protocol
// (specs/client-protocol-extensions.md, row 1925). A read reports the redacted layered configuration
// with each value's origin (the `/debug-config` provenance of the folder) and the managed
// requirements; a write validates every edit against the strict configuration schema first and then
// replaces the user's config file through a temporary file and a rename, all or nothing.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { atomicWriteJson, createConfig, parseCliConfigPatch } from "@orvlet/adapters/config";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { AcpError, AcpErrorCode, parseParams } from "./../protocol.js";

const cwd = z.string().min(1).max(4096).refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value), {
  message: "must be an absolute path",
});
const SEGMENT = /^[A-Za-z0-9_@:$-]{1,128}$/u;
const keyPath = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.split(".").every((segment) => SEGMENT.test(segment)), { message: "must be a dotted path such as features.compact" });

export const configParamsSchemas = {
  read: z.object({ cwd, keyPrefix: z.string().min(1).max(512).optional() }).strict(),
  write: z
    .object({
      cwd,
      edits: z
        .array(
          z
            .object({
              keyPath,
              value: z.unknown(),
              mergeStrategy: z.enum(["replace", "upsert"]).default("replace"),
            })
            .strict(),
        )
        .min(1)
        .max(64),
      expectedVersion: z.string().min(1).max(128).optional(),
    })
    .strict(),
};

/** Configuration keys the runtime reads while a session runs; a write to them reaches open sessions. */
export const LIVE_CONFIG_KEYS = ["features.compact", "features.rewind", "modelAnomalyGuard"] as const;

export interface LiveConfigPatch {
  compactEnabled?: boolean;
  rewindEnabled?: boolean;
  modelAnomalyGuard?: Record<string, number>;
}

export interface OpenConfigSession {
  id: string;
  cwd: string;
  applyConfig(patch: LiveConfigPatch): void;
}

export interface ConfigApiDeps {
  env: NodeJS.ProcessEnv;
  notify(method: string, params: unknown): void;
  openSessions(): Iterable<OpenConfigSession>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function versionOf(raw: string | undefined): string {
  return raw === undefined ? "none" : createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

function setAtPath(root: Record<string, unknown>, path: string, value: unknown, strategy: "replace" | "upsert"): void {
  const segments = path.split(".");
  let cursor = root;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (!isRecord(next)) cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  const last = segments.at(-1)!;
  if (value === null) {
    delete cursor[last];
    return;
  }
  const current = cursor[last];
  cursor[last] = strategy === "upsert" && isRecord(current) && isRecord(value) ? { ...current, ...value } : value;
}

function readPath(root: unknown, path: string): unknown {
  let cursor: unknown = root;
  for (const segment of path.split(".")) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

export class ClientConfigApi {
  constructor(private readonly deps: ConfigApiDeps) {}

  private factory(folder: string) {
    return createConfig({ env: this.deps.env, workingDirectory: folder });
  }

  async read(rawParams: unknown) {
    const params = parseParams(configParamsSchemas.read, rawParams);
    const folder = resolve(params.cwd);
    const result = this.factory(folder);
    const provenance = result.provenance;
    const prefix = params.keyPrefix;
    const entries = (provenance?.entries ?? []).filter((entry) => !prefix || entry.key === prefix || entry.key.startsWith(prefix));
    const managed = await loadManagedRequirements({ env: this.deps.env });
    const requirements = managed.requirements;
    const raw = await readFile(result.sources.user.path, "utf8").catch(() => undefined);
    return {
      version: versionOf(raw),
      userConfigPath: result.sources.user.path,
      entries,
      files: provenance?.files ?? [],
      diagnostics: provenance?.diagnostics ?? [],
      truncated: provenance?.truncated ?? false,
      requirements: {
        active: requirements !== null,
        ...(managed.filePath ? { filePath: managed.filePath } : {}),
        ...(managed.error ? { error: managed.error } : {}),
        ...(requirements?.allowedPermissionModes ? { allowedPermissionModes: requirements.allowedPermissionModes } : {}),
        ...(requirements?.allowedSandboxModes ? { allowedSandboxModes: requirements.allowedSandboxModes } : {}),
        ...(requirements?.allowedSandboxNetwork ? { allowedSandboxNetwork: requirements.allowedSandboxNetwork } : {}),
        ...(requirements?.mcpServerAllowlist ? { mcpServerAllowlist: requirements.mcpServerAllowlist } : {}),
        pluginPolicy: requirements?.plugins !== undefined,
        restrictedProfile: requirements?.restrictedProfile !== undefined,
        managedHooks: requirements?.hooks !== undefined,
      },
    };
  }

  async write(rawParams: unknown) {
    const params = parseParams(configParamsSchemas.write, rawParams);
    const folder = resolve(params.cwd);
    const before = this.factory(folder);
    const filePath = before.sources.user.path;
    const raw = await readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw new AcpError(AcpErrorCode.InternalError, "The user config file could not be read.");
    });
    const version = versionOf(raw);
    if (params.expectedVersion !== undefined && params.expectedVersion !== version)
      throw new AcpError(AcpErrorCode.InvalidParams, "The config file changed since it was read; read it again.", {
        reason: "version_conflict",
        version,
      });
    let current: Record<string, unknown> = {};
    if (raw !== undefined && raw.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) throw new Error("not an object");
        current = parsed;
      } catch {
        throw new AcpError(AcpErrorCode.InvalidParams, "The user config file is not a JSON object; fix it before writing.", { reason: "config_file_invalid" });
      }
    }

    // Managed requirements (specs/managed-policy.md): an edit may not set what the administrator forbids.
    const managed = await loadManagedRequirements({ env: this.deps.env });
    const allowedModes = managed.requirements?.allowedPermissionModes;

    // Each edit must be valid on its own (so the error names it) and all edits together must be valid.
    params.edits.forEach((edit, editIndex) => {
      const alone: Record<string, unknown> = {};
      setAtPath(alone, edit.keyPath, edit.value === null ? undefined : edit.value, "replace");
      if (edit.value !== null) {
        try {
          parseCliConfigPatch(alone);
        } catch {
          throw new AcpError(AcpErrorCode.InvalidParams, `Invalid config edit ${editIndex + 1}: ${edit.keyPath} is an unknown key or has an invalid value. Nothing was written.`, {
            reason: "invalid_edit",
            editIndex,
            keyPath: edit.keyPath,
          });
        }
      }
      if (edit.keyPath === "permission.mode" && allowedModes && !allowedModes.includes(edit.value as never))
        throw new AcpError(AcpErrorCode.InvalidParams, `Your administrator does not allow the permission mode ${String(edit.value)}. Nothing was written.`, {
          reason: "managed_requirement",
          editIndex,
          keyPath: edit.keyPath,
        });
    });
    const next = structuredClone(current);
    for (const edit of params.edits) setAtPath(next, edit.keyPath, edit.value, edit.mergeStrategy);
    const touchedTop = [...new Set(params.edits.map((edit) => edit.keyPath.split(".")[0]!))];
    try {
      parseCliConfigPatch(Object.fromEntries(touchedTop.map((key) => [key, next[key]]).filter(([, value]) => value !== undefined)));
    } catch {
      throw new AcpError(AcpErrorCode.InvalidParams, "The edits together make an invalid configuration. Nothing was written.", { reason: "invalid_result" });
    }

    await atomicWriteJson(filePath, next);

    const after = this.factory(folder);
    const keys = params.edits.map((edit) => edit.keyPath);
    const live: LiveConfigPatch = {};
    const appliedLive: string[] = [];
    for (const key of LIVE_CONFIG_KEYS) {
      const touched = keys.some((edited) => edited === key || key.startsWith(`${edited}.`) || edited.startsWith(`${key}.`));
      if (!touched) continue;
      // The effective value after every layer (project, environment, CLI), not the value written.
      const effective = readPath(after.config, key);
      if (key === "modelAnomalyGuard") {
        if (!isRecord(effective)) continue;
        live.modelAnomalyGuard = Object.fromEntries(Object.entries(effective).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
      } else if (typeof effective === "boolean") {
        if (key === "features.compact") live.compactEnabled = effective;
        else live.rewindEnabled = effective;
      } else continue;
      appliedLive.push(key);
    }
    if (appliedLive.length > 0) {
      for (const session of this.deps.openSessions()) {
        if (resolve(session.cwd) === folder) session.applyConfig(live);
      }
    }
    this.deps.notify("_orvlet/config/changed", { keys });
    return {
      version: versionOf(await readFile(filePath, "utf8")),
      userConfigPath: filePath,
      written: keys,
      appliedLive,
      appliesToNewSessions: keys.filter((key) => !appliedLive.includes(key)),
    };
  }
}
