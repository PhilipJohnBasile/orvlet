// Specification files of `orvlet migrate` (specs/multi-repo-migration-pipeline.md): YAML or JSON,
// validated completely before any repository is touched.
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const checkSchema = z.strictObject({
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(32_768)).max(256).optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
});

export const migrationSpecSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u, "must be lowercase letters, digits and dashes (at most 64)"),
  branch: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9._/-]+$/u, "may contain only letters, digits, '.', '_', '/' and '-'")
    .refine((value) => !value.startsWith("-") && !value.includes("..") && !value.endsWith("/") && !value.endsWith(".lock"), "is not a valid branch name")
    .optional(),
  mode: z.enum(["build", "edit"]).optional(),
  agent: z
    .string()
    .regex(/^(default|reviewer|planner|orchestrator|custom:[A-Za-z0-9._-]{1,64})$/u)
    .optional(),
  prompt: z.string().min(1).max(100_000),
  repositories: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(4096),
        prompt: z.string().min(1).max(100_000).optional(),
        check: checkSchema.optional(),
      }),
    )
    .min(1)
    .max(20),
});

export type MigrationSpec = z.infer<typeof migrationSpecSchema>;

export class MigrationSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationSpecError";
  }
}

/** Parses a specification's text; `.json` files are JSON, everything else is YAML. */
export function parseMigrationSpec(text: string, fileName: string): MigrationSpec {
  let value: unknown;
  try {
    value = fileName.toLowerCase().endsWith(".json") ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 100 });
  } catch (error) {
    throw new MigrationSpecError(`${fileName} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = migrationSpecSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new MigrationSpecError(`${fileName}: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? "is invalid"}`);
  }
  return parsed.data;
}
