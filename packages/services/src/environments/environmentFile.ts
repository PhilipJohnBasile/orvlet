// Parsing and runtime validation of the checked-in project environment file
// (`.orvlet/environment.toml`, specs/project-environments.md). Pure: callers do the I/O.
import { createHash } from "node:crypto";
import {
  PROJECT_ENVIRONMENT_ACTION_ICONS,
  type ProjectEnvironmentDefinition,
} from "@orvlet/shared";
import { parse as parseToml, stringify as stringifyToml, TomlError } from "smol-toml";
import { z } from "zod";

/** Files larger than this are rejected without parsing. */
export const MAX_ENVIRONMENT_FILE_BYTES = 256 * 1024;
const MAX_SCRIPT_CHARS = 64 * 1024;
const MAX_ACTIONS = 20;
const MAX_SERVERS = 10;
const MAX_ENV_VARS = 100;
const DEFAULT_SETUP_TIMEOUT_SECONDS = 30 * 60;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables the Host sets itself; a project file may not override them. */
const RESERVED_ENV_PREFIX = "ORVLET_";
export const CREDENTIAL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const nonEmptyText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => value.trim().length > 0, "must not be empty");

const scriptSchema = z.strictObject({
  script: nonEmptyText(MAX_SCRIPT_CHARS),
  timeout_seconds: z.number().int().min(1).max(24 * 60 * 60).optional(),
});

const relativeCwdSchema = z
  .string()
  .max(512)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]/).includes(".."),
    "must be a project-relative path without '..'",
  );

const actionSchema = z.strictObject({
  name: nonEmptyText(80),
  command: nonEmptyText(MAX_SCRIPT_CHARS),
  icon: z.enum(PROJECT_ENVIRONMENT_ACTION_ICONS).optional(),
  shortcut: z.number().int().min(1).max(9).optional(),
  run_on_settle: z.boolean().optional(),
  stop_on_settle: z.boolean().optional(),
});

const serverSchema = z.strictObject({
  name: nonEmptyText(80),
  command: nonEmptyText(MAX_SCRIPT_CHARS),
  cwd: relativeCwdSchema.optional(),
  url: z
    .string()
    .max(2048)
    .refine((value) => /^https?:\/\/[^\s]+$/i.test(value), "must be an http or https URL")
    .optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

const envSchema = z
  .record(z.string(), z.string().max(8192))
  .superRefine((env, ctx) => {
    const names = Object.keys(env);
    if (names.length > MAX_ENV_VARS) {
      ctx.addIssue({ code: "custom", message: `at most ${MAX_ENV_VARS} variables are allowed` });
    }
    for (const name of names) {
      if (!ENV_NAME_PATTERN.test(name)) {
        ctx.addIssue({ code: "custom", path: [name], message: "is not a valid variable name" });
      } else if (name.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
        ctx.addIssue({ code: "custom", path: [name], message: "uses the reserved ORVLET_ prefix" });
      }
    }
  });

const secretsSchema = z.record(z.string(), z.string()).superRefine((secrets, ctx) => {
  for (const [name, credential] of Object.entries(secrets)) {
    if (!ENV_NAME_PATTERN.test(name) || name.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
      ctx.addIssue({ code: "custom", path: [name], message: "is not a valid variable name" });
    }
    if (!CREDENTIAL_NAME_PATTERN.test(credential)) {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: "must name a credential (letters, digits, '.', '_' or '-')",
      });
    }
  }
});

const settingsSchema = z
  .strictObject({
    image_attachment_max_mb: z.number().int().min(1).max(100).optional(),
  })
  .optional();

const environmentFileSchema = z
  .strictObject({
    version: z.literal(1),
    name: z.string().max(80).optional(),
    setup: scriptSchema.optional(),
    cleanup: scriptSchema.optional(),
    env: envSchema.optional(),
    secrets: secretsSchema.optional(),
    actions: z.array(actionSchema).max(MAX_ACTIONS).optional(),
    servers: z.array(serverSchema).max(MAX_SERVERS).optional(),
    auto_verify: z.boolean().optional(),
    settings: settingsSchema,
  })
  .superRefine((file, ctx) => {
    const actionIds = new Set<string>();
    const shortcuts = new Set<number>();
    file.actions?.forEach((action, index) => {
      const id = slugifyEnvironmentName(action.name);
      if (actionIds.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["actions", index, "name"],
          message: "duplicates another action name",
        });
      }
      actionIds.add(id);
      if (action.shortcut !== undefined) {
        if (shortcuts.has(action.shortcut)) {
          ctx.addIssue({
            code: "custom",
            path: ["actions", index, "shortcut"],
            message: "is already used by another action",
          });
        }
        shortcuts.add(action.shortcut);
      }
    });
    const serverIds = new Set<string>();
    file.servers?.forEach((server, index) => {
      const id = slugifyEnvironmentName(server.name);
      if (serverIds.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["servers", index, "name"],
          message: "duplicates another server name",
        });
      }
      serverIds.add(id);
    });
    for (const name of Object.keys(file.secrets ?? {})) {
      if (file.env && Object.hasOwn(file.env, name)) {
        ctx.addIssue({
          code: "custom",
          path: ["secrets", name],
          message: "is also declared in [env]",
        });
      }
    }
  });

type EnvironmentFileInput = z.infer<typeof environmentFileSchema>;

export type ParseEnvironmentFileResult =
  | { ok: true; definition: ProjectEnvironmentDefinition }
  | { ok: false; issues: string[] };

export function slugifyEnvironmentName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "item";
}

export function hashEnvironmentFileContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  if (path.length === 0) return "file";
  return path
    .map((segment, index) =>
      typeof segment === "number" ? `[${segment + 1}]` : `${index === 0 ? "" : "."}${String(segment)}`,
    )
    .join("");
}

export function parseEnvironmentFile(content: string): ParseEnvironmentFileResult {
  if (Buffer.byteLength(content, "utf8") > MAX_ENVIRONMENT_FILE_BYTES) {
    return { ok: false, issues: [`The file is larger than ${MAX_ENVIRONMENT_FILE_BYTES} bytes.`] };
  }
  let raw: unknown;
  try {
    raw = parseToml(content);
  } catch (error) {
    const message =
      error instanceof TomlError
        ? `TOML syntax error at line ${error.line}, column ${error.column}: ${error.message.split("\n")[0]}`
        : `TOML syntax error: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, issues: [message] };
  }
  const result = environmentFileSchema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`),
    };
  }
  return { ok: true, definition: toDefinition(result.data) };
}

function toDefinition(file: EnvironmentFileInput): ProjectEnvironmentDefinition {
  return {
    version: 1,
    ...(file.name?.trim() ? { name: file.name.trim() } : {}),
    ...(file.setup
      ? {
          setup: {
            script: file.setup.script,
            timeoutSeconds: file.setup.timeout_seconds ?? DEFAULT_SETUP_TIMEOUT_SECONDS,
          },
        }
      : {}),
    ...(file.cleanup
      ? {
          cleanup: {
            script: file.cleanup.script,
            timeoutSeconds: file.cleanup.timeout_seconds ?? DEFAULT_SETUP_TIMEOUT_SECONDS,
          },
        }
      : {}),
    actions: (file.actions ?? []).map((action) => ({
      id: slugifyEnvironmentName(action.name),
      name: action.name.trim(),
      command: action.command,
      ...(action.icon ? { icon: action.icon } : {}),
      ...(action.shortcut !== undefined ? { shortcut: action.shortcut } : {}),
      ...(action.run_on_settle ? { runOnSettle: true } : {}),
      ...(action.stop_on_settle ? { stopOnSettle: true } : {}),
    })),
    servers: (file.servers ?? []).map((server) => ({
      id: slugifyEnvironmentName(server.name),
      name: server.name.trim(),
      command: server.command,
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(server.port !== undefined ? { port: server.port } : {}),
    })),
    env: { ...file.env },
    secrets: { ...file.secrets },
    ...(file.auto_verify === false ? { autoVerify: false } : {}),
    ...(file.settings?.image_attachment_max_mb !== undefined
      ? { settings: { imageAttachmentMaxMb: file.settings.image_attachment_max_mb } }
      : {}),
  };
}

/** Serializes a definition back to the file format (used by the settings editor). */
export function serializeEnvironmentDefinition(definition: ProjectEnvironmentDefinition): string {
  const table: Record<string, unknown> = { version: 1 };
  if (definition.name) table.name = definition.name;
  if (definition.autoVerify === false) table.auto_verify = false;
  if (definition.settings?.imageAttachmentMaxMb !== undefined) {
    table.settings = { image_attachment_max_mb: definition.settings.imageAttachmentMaxMb };
  }
  const script = (value: ProjectEnvironmentDefinition["setup"]) =>
    value
      ? {
          script: value.script,
          ...(value.timeoutSeconds !== undefined && value.timeoutSeconds !== DEFAULT_SETUP_TIMEOUT_SECONDS
            ? { timeout_seconds: value.timeoutSeconds }
            : {}),
        }
      : undefined;
  if (definition.setup) table.setup = script(definition.setup);
  if (definition.cleanup) table.cleanup = script(definition.cleanup);
  if (Object.keys(definition.env).length > 0) table.env = definition.env;
  if (Object.keys(definition.secrets).length > 0) table.secrets = definition.secrets;
  if (definition.actions.length > 0) {
    table.actions = definition.actions.map((action) => ({
      name: action.name,
      command: action.command,
      ...(action.icon ? { icon: action.icon } : {}),
      ...(action.shortcut !== undefined ? { shortcut: action.shortcut } : {}),
      ...(action.runOnSettle ? { run_on_settle: true } : {}),
      ...(action.stopOnSettle ? { stop_on_settle: true } : {}),
    }));
  }
  if (definition.servers.length > 0) {
    table.servers = definition.servers.map((server) => ({
      name: server.name,
      command: server.command,
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(server.port !== undefined ? { port: server.port } : {}),
    }));
  }
  return `# Orvlet project environment. See specs/project-environments.md.\n${stringifyToml(table)}\n`;
}

export function credentialKeyForEnvironmentSecret(credentialName: string): string {
  return `environment-secret:${credentialName}`;
}
