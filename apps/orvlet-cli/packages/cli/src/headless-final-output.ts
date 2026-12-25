// Final-message handling for `orvlet exec` (specs/headless-cli.md): the --output-schema file and its
// instruction, the local JSON Schema check of the final message, and the atomic -o write. The
// schema is never sent as a provider response format; this local check is the contract.
import { randomBytes } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { JsonSchema } from "@orvlet/contracts";
import { validateJsonSchemaValue } from "@orvlet/core";

export const OUTPUT_SCHEMA_MAX_BYTES = 256 * 1024;
export const SCHEMA_MISMATCH_EXIT_CODE = 3;
const MAX_REPORTED_SCHEMA_ERRORS = 10;

export class HeadlessUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HeadlessUsageError";
  }
}

/** Reads and checks the schema file before any model request is made. */
export async function loadOutputSchema(path: string, cwd: string): Promise<JsonSchema> {
  const absolute = resolve(cwd, path);
  let size: number;
  try {
    size = (await stat(absolute)).size;
  } catch {
    throw new HeadlessUsageError(`--output-schema: cannot read ${path}.`);
  }
  if (size > OUTPUT_SCHEMA_MAX_BYTES) {
    throw new HeadlessUsageError(`--output-schema: ${path} is larger than 256 KiB.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(absolute, "utf8"));
  } catch {
    throw new HeadlessUsageError(`--output-schema: ${path} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HeadlessUsageError(`--output-schema: ${path} must contain a JSON Schema object.`);
  }
  return parsed as JsonSchema;
}

/** The instruction appended to the prompt when --output-schema is given. */
export function outputSchemaInstruction(schema: JsonSchema): string {
  return [
    "",
    "",
    "Your final answer must be a single JSON value that matches the JSON Schema below.",
    "Reply with only that JSON value: no explanation and no Markdown around it.",
    "",
    JSON.stringify(schema, null, 2),
  ].join("\n");
}

/** Removes one surrounding Markdown code fence (```json … ```), if the whole message is fenced. */
export function stripSingleCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```[A-Za-z0-9_-]*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  return match ? (match[1] ?? "") : trimmed;
}

export type FinalMessageCheck = { ok: true; value: unknown } | { ok: false; errors: string[] };

export function checkFinalMessageAgainstSchema(message: string, schema: JsonSchema): FinalMessageCheck {
  let value: unknown;
  try {
    value = JSON.parse(stripSingleCodeFence(message));
  } catch {
    return { ok: false, errors: ["The final message is not valid JSON."] };
  }
  const result = validateJsonSchemaValue(value, schema);
  if (result.valid) return { ok: true, value };
  return { ok: false, errors: result.errors.slice(0, MAX_REPORTED_SCHEMA_ERRORS) };
}

export function formatSchemaMismatch(errors: readonly string[]): string {
  return ["The final message does not match the output schema:", ...errors.map((error) => `  - ${error}`)].join(
    "\n",
  );
}

/** Creates or replaces `path` through a temporary file in the same folder and a rename. */
export async function writeFileAtomic(path: string, content: string, mode = 0o644): Promise<void> {
  const folder = dirname(path);
  const temporary = join(folder, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
