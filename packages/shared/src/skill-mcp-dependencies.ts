import { z } from "zod";

export const SKILL_MCP_DEPENDENCY_MAX_BYTES = 64 * 1024;
export const SKILL_MCP_DEPENDENCY_MAX_COUNT = 32;
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes("\0"));
const path = text(16_384).min(1);
const name = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
const values = z
  .record(text(256).min(1), text(4096))
  .refine((value) => Object.keys(value).length <= 32);
const url = z
  .string()
  .max(4096)
  .url()
  .refine((value) => {
    const parsed = new URL(value);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash
    );
  }, "Use an HTTP(S) URL without embedded credentials or fragment.");
export const skillMcpConfigSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("stdio"),
      command: text(4096).min(1),
      args: z.array(text(4096)).max(100),
      env: values.optional(),
    })
    .strict(),
  z.object({ type: z.literal("http"), url, headers: values.optional() }).strict(),
  z.object({ type: z.literal("sse"), url, headers: values.optional() }).strict(),
]);
export const skillMcpDependencySchema = z
  .object({
    id: z.string().regex(/^mcp-\d+$/u),
    name: text(128).min(1),
    description: text(1024),
    config: skillMcpConfigSchema.optional(),
    error: text(1024).optional(),
  })
  .strict();
export const skillMcpDependencyReadRequestSchema = z
  .object({
    workspacePath: path,
    workspaceIdentity: text(4096).optional(),
    skillId: text(4096).min(1),
  })
  .strict();
export const skillMcpDependencySnapshotSchema = z
  .object({
    skillId: text(4096).min(1),
    skillName: text(1024).min(1),
    skillPath: path,
    sourcePath: path.optional(),
    sourceFormat: z.enum(["orvlet", "openai"]).optional(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    dependencies: z.array(skillMcpDependencySchema).max(SKILL_MCP_DEPENDENCY_MAX_COUNT),
    error: text(1024).optional(),
  })
  .strict();
export const skillMcpDependencyInstallRequestSchema = skillMcpDependencyReadRequestSchema
  .extend({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    dependencyId: z.string().regex(/^mcp-\d+$/u),
    scope: z.enum(["user", "workspace"]),
    confirmed: z.literal(true),
  })
  .strict();
export const skillMcpDependencyInstallResultSchema = z
  .object({
    name,
    scope: z.enum(["user", "workspace"]),
    enabled: z.literal(false),
    configPath: path,
  })
  .strict();
export const skillMcpDependencyNameSchema = name;
export type SkillMcpConfig = z.infer<typeof skillMcpConfigSchema>;
export type SkillMcpDependency = z.infer<typeof skillMcpDependencySchema>;
export type SkillMcpDependencyReadRequest = z.infer<typeof skillMcpDependencyReadRequestSchema>;
export type SkillMcpDependencySnapshot = z.infer<typeof skillMcpDependencySnapshotSchema>;
export type SkillMcpDependencyInstallRequest = z.infer<
  typeof skillMcpDependencyInstallRequestSchema
>;
export type SkillMcpDependencyInstallResult = z.infer<typeof skillMcpDependencyInstallResultSchema>;
