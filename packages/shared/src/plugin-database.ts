/**
 * The plugin database (specs/plugin-surfaces.md, "Plugin database"): each plugin's own SQLite file,
 * used by its surfaces through the Host and by its own extensions. Pure: request schemas, limits,
 * the statement rule and result shapes. No I/O; the engine that runs a statement is in
 * `@orvlet/shared/node/plugin-database`.
 */
import { z } from "zod";

export const PLUGIN_DATABASE_MAX_SQL_CHARS = 16_384;
export const PLUGIN_DATABASE_MAX_PARAMS = 100;
/** SQL text and string parameters together. */
export const PLUGIN_DATABASE_MAX_REQUEST_CHARS = 1024 * 1024;
export const PLUGIN_DATABASE_MAX_ROWS = 1_000;
export const PLUGIN_DATABASE_MAX_RESULT_BYTES = 1024 * 1024;
export const PLUGIN_DATABASE_MAX_BYTES = 32 * 1024 * 1024;
/** How long the Host's helper may run one statement before it is stopped. */
export const PLUGIN_DATABASE_TIMEOUT_MS = 5_000;
/** How long a statement waits for another connection's lock. */
export const PLUGIN_DATABASE_BUSY_TIMEOUT_MS = 2_000;

/** Statements a plugin database runs, by their first keyword. */
export const PLUGIN_DATABASE_STATEMENT_KEYWORDS = [
  "SELECT",
  "VALUES",
  "WITH",
  "INSERT",
  "REPLACE",
  "UPDATE",
  "DELETE",
  "CREATE",
  "DROP",
  "ALTER",
] as const;

export const PLUGIN_DATABASE_STATEMENT_REFUSED =
  "A plugin database runs only SELECT, VALUES, WITH, INSERT, REPLACE, UPDATE, DELETE, CREATE, DROP and ALTER statements.";
export const PLUGIN_DATABASE_ONE_STATEMENT = "Run one statement at a time.";
export const PLUGIN_DATABASE_EMPTY_STATEMENT = "A statement is required.";
export const PLUGIN_DATABASE_NOT_A_PLUGIN = "Only extensions from a plugin have a plugin database.";

const PARAM_NAME_PATTERN = /^[:@$]?[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const paramValueSchema = z.union([
  z.string(),
  z.number().refine(Number.isFinite, "Numbers must be finite."),
  z.boolean(),
  z.null(),
]);
export type PluginDatabaseParamValue = z.infer<typeof paramValueSchema>;

const paramsSchema = z.union([
  z.array(paramValueSchema).max(PLUGIN_DATABASE_MAX_PARAMS, `At most ${PLUGIN_DATABASE_MAX_PARAMS} parameters.`),
  z
    .record(z.string().regex(PARAM_NAME_PATTERN, "A parameter name is a letter or _ followed by letters, digits or _."), paramValueSchema)
    .refine((value) => Object.keys(value).length <= PLUGIN_DATABASE_MAX_PARAMS, `At most ${PLUGIN_DATABASE_MAX_PARAMS} parameters.`),
]);

export const pluginDatabaseRequestSchema = z
  .object({
    op: z.enum(["exec", "query"]),
    sql: z
      .string()
      .max(PLUGIN_DATABASE_MAX_SQL_CHARS, `A statement is at most ${PLUGIN_DATABASE_MAX_SQL_CHARS} characters.`),
    params: paramsSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    const strings = request.params === undefined ? [] : Object.values(request.params);
    const size = strings.reduce<number>((total, value) => total + (typeof value === "string" ? value.length : 0), request.sql.length);
    if (size > PLUGIN_DATABASE_MAX_REQUEST_CHARS) {
      context.addIssue({ code: "custom", message: "The statement and its parameters are larger than 1 MiB." });
    }
  });
export type PluginDatabaseRequest = z.infer<typeof pluginDatabaseRequestSchema>;

export interface PluginDatabaseExecResult {
  changes: number;
  lastInsertRowid: number;
}
export interface PluginDatabaseQueryResult {
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
  truncated: boolean;
}
export type PluginDatabaseResult = PluginDatabaseExecResult | PluginDatabaseQueryResult;

const cellSchema = z.union([z.string(), z.number(), z.null()]);
/** Runtime validation of what the engine answered (the Host reads it from another process). */
export const pluginDatabaseResultSchema = z.union([
  z.object({ changes: z.number(), lastInsertRowid: z.number() }).strict(),
  z
    .object({
      columns: z.array(z.string()).max(2_000),
      rows: z.array(z.record(z.string(), cellSchema)).max(PLUGIN_DATABASE_MAX_ROWS),
      truncated: z.boolean(),
    })
    .strict(),
]);

/** Parses a request and checks its statement rule; throws a readable error. */
export function parsePluginDatabaseRequest(value: unknown): PluginDatabaseRequest {
  const parsed = pluginDatabaseRequestSchema.safeParse(value);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid database request.");
  assertPluginDatabaseStatement(parsed.data.sql);
  return parsed.data;
}

/**
 * The first keyword of a statement, after spaces and `--`/`/* *\/` comments, in upper case; or
 * null when the text has no keyword there (empty, only comments, or another character first).
 */
export function pluginDatabaseFirstKeyword(sql: string): string | null {
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (/\s/u.test(char)) {
      index += 1;
    } else if (sql.startsWith("--", index)) {
      const end = sql.indexOf("\n", index);
      if (end < 0) return null;
      index = end + 1;
    } else if (sql.startsWith("/*", index)) {
      const end = sql.indexOf("*/", index + 2);
      if (end < 0) return null;
      index = end + 2;
    } else {
      break;
    }
  }
  const match = /^[A-Za-z]+/u.exec(sql.slice(index));
  return match ? match[0].toUpperCase() : null;
}

/**
 * The statement rule ("Plugin database"): the first keyword is one of the allowed ones. The engine
 * also refuses a second statement after SQLite compiled the first.
 */
export function assertPluginDatabaseStatement(sql: string): void {
  const keyword = pluginDatabaseFirstKeyword(sql);
  if (keyword === null) {
    if (sql.trim() === "" || /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*$/u.test(sql)) {
      throw new Error(PLUGIN_DATABASE_EMPTY_STATEMENT);
    }
    throw new Error(PLUGIN_DATABASE_STATEMENT_REFUSED);
  }
  if (!(PLUGIN_DATABASE_STATEMENT_KEYWORDS as readonly string[]).includes(keyword)) {
    throw new Error(PLUGIN_DATABASE_STATEMENT_REFUSED);
  }
}

/** Bridge tool names a plugin surface may call for its database (answered by the renderer). */
export const PLUGIN_DATABASE_TOOL_OPS = {
  orvlet_db_exec: "exec",
  orvlet_db_query: "query",
} as const;

export function isPluginDatabaseToolName(name: string): name is keyof typeof PLUGIN_DATABASE_TOOL_OPS {
  return Object.hasOwn(PLUGIN_DATABASE_TOOL_OPS, name);
}

/** The database request of a bridge tool call, or null when the call is not a database call. */
export function pluginDatabaseRequestForToolCall(
  name: string,
  args: Record<string, unknown>,
): PluginDatabaseRequest | null {
  if (!isPluginDatabaseToolName(name)) return null;
  return parsePluginDatabaseRequest({ ...args, op: PLUGIN_DATABASE_TOOL_OPS[name] });
}
