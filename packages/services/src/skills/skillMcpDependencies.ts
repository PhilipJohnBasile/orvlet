import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  SKILL_MCP_DEPENDENCY_MAX_BYTES,
  SKILL_MCP_DEPENDENCY_MAX_COUNT,
  skillMcpConfigSchema,
  skillMcpDependencyNameSchema,
  skillMcpDependencySnapshotSchema,
  type SkillSummary,
  type SkillMcpDependency,
  type SkillMcpDependencySnapshot,
} from "@orvlet/shared";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const display = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/[\p{Cc}]/gu, " ").slice(0, max) : "";
function contained(root: string, path: string) {
  const part = relative(root, path);
  return (
    part !== ".." &&
    !part.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(part)
  );
}

function declaration(
  value: unknown,
  index: number,
  format: "orvlet" | "openai",
): SkillMcpDependency {
  const entry = record(value) ? value : {};
  const base = {
    id: `mcp-${index}`,
    name: display(entry.value, 128) || `Dependency ${index + 1}`,
    description: display(entry.description, 1024),
  };
  const fail = (error: string) => ({ ...base, error });
  if (!record(value) || entry.type !== "mcp")
    return fail("Only explicitly declared MCP dependencies are supported.");
  const parsedName = skillMcpDependencyNameSchema.safeParse(entry.value);
  if (!parsedName.success)
    return fail(
      "The dependency needs a server name using letters, numbers, dots, underscores or hyphens.",
    );
  if (
    entry.description !== undefined &&
    (typeof entry.description !== "string" || entry.description.length > 1024)
  )
    return fail("The dependency description is invalid or too long.");
  const supported =
    format === "openai"
      ? new Set(["type", "value", "description", "transport", "url"])
      : new Set([
          "type",
          "value",
          "description",
          "transport",
          "url",
          "command",
          "args",
          "env",
          "headers",
        ]);
  if (Object.keys(entry).some((key) => !supported.has(key)))
    return fail(
      "The declaration contains unsupported fields. It cannot be installed without losing declared settings.",
    );
  let config: unknown;
  if (format === "orvlet" && entry.transport === "stdio") {
    if (entry.url !== undefined || entry.headers !== undefined)
      return fail("A stdio dependency cannot also declare an HTTP endpoint.");
    config = {
      type: "stdio",
      command: entry.command,
      args: entry.args ?? [],
      ...(entry.env !== undefined ? { env: entry.env } : {}),
    };
  } else if (
    entry.transport === "streamable_http" ||
    (format === "orvlet" && entry.transport === "sse")
  ) {
    if (entry.command !== undefined || entry.args !== undefined || entry.env !== undefined)
      return fail("An HTTP dependency cannot also declare a local command.");
    config = {
      type: entry.transport === "sse" ? "sse" : "http",
      url: entry.url,
      ...(entry.headers !== undefined ? { headers: entry.headers } : {}),
    };
  } else
    return fail(
      "This dependency transport is unsupported. No command or endpoint has been inferred.",
    );
  const parsed = skillMcpConfigSchema.safeParse(config);
  if (!parsed.success)
    return fail(
      "The declared MCP command, arguments, URL or settings are invalid or exceed their limits.",
    );
  return { ...base, name: parsedName.data, config: parsed.data };
}

/** Sidecars are untrusted metadata; this path never executes or connects their declarations. */
export async function readSkillMcpDependencies(
  skill: SkillSummary,
): Promise<SkillMcpDependencySnapshot> {
  const skillDirectory = await realpath(dirname(skill.path));
  let sourcePath: string | undefined, sourceFormat: "orvlet" | "openai" | undefined;
  let raw = "",
    error: string | undefined;
  try {
    for (const format of ["orvlet", "openai"] as const) {
      const candidate = join(skillDirectory, "agents", `${format}.yaml`);
      try {
        await lstat(candidate);
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw failure;
      }
      sourcePath = candidate;
      sourceFormat = format;
      const resolved = await realpath(candidate);
      if (!contained(skillDirectory, resolved))
        throw new Error("The dependency sidecar leaves its installed skill directory.");
      const file = await open(
        resolved,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        const metadata = await file.stat();
        if (!metadata.isFile() || metadata.size > SKILL_MCP_DEPENDENCY_MAX_BYTES)
          throw new Error("The dependency sidecar must be a regular file no larger than 64 KiB.");
        const buffer = Buffer.alloc(SKILL_MCP_DEPENDENCY_MAX_BYTES + 1);
        let count = 0;
        while (count < buffer.length) {
          const next = await file.read(buffer, count, buffer.length - count, count);
          if (!next.bytesRead) break;
          count += next.bytesRead;
        }
        if (count > SKILL_MCP_DEPENDENCY_MAX_BYTES)
          throw new Error("The dependency sidecar exceeds 64 KiB.");
        const finalPath = await realpath(candidate);
        const [finalFile, finalHandle] = await Promise.all([stat(finalPath), file.stat()]);
        if (
          finalPath !== resolved ||
          !contained(skillDirectory, finalPath) ||
          [finalFile, finalHandle].some(
            (value) =>
              !value.isFile() ||
              value.dev !== metadata.dev ||
              value.ino !== metadata.ino ||
              value.size !== count ||
              value.mtimeMs !== metadata.mtimeMs ||
              value.ctimeMs !== metadata.ctimeMs,
          )
        )
          throw new Error("The dependency source changed while it was read. Refresh the skill.");
        raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, count));
      } finally {
        await file.close();
      }
      break;
    }
  } catch (failure) {
    error =
      failure instanceof Error && failure.message.startsWith("The dependency")
        ? failure.message
        : "The dependency sidecar could not be read safely. Refresh or repair the installed skill.";
  }
  const dependencies: SkillMcpDependency[] = [];
  if (sourceFormat && !error) {
    try {
      const parsed: unknown = parseYaml(raw, { maxAliasCount: 20 });
      if (!record(parsed)) throw new Error("Expected a metadata object.");
      if (parsed.dependencies !== undefined) {
        if (
          !record(parsed.dependencies) ||
          !Array.isArray(parsed.dependencies.tools) ||
          parsed.dependencies.tools.length > SKILL_MCP_DEPENDENCY_MAX_COUNT
        )
          throw new Error("Invalid dependency list.");
        dependencies.push(
          ...parsed.dependencies.tools.map((entry, index) =>
            declaration(entry, index, sourceFormat!),
          ),
        );
        const counts = new Map<string, number>();
        for (const dependency of dependencies)
          counts.set(
            dependency.name.toLowerCase(),
            (counts.get(dependency.name.toLowerCase()) ?? 0) + 1,
          );
        for (const dependency of dependencies) {
          if (counts.get(dependency.name.toLowerCase())! > 1) {
            delete dependency.config;
            dependency.error = "Duplicate dependency server name in this declaration.";
          }
        }
      }
    } catch {
      error = "The dependency sidecar is invalid YAML or must declare at most 32 dependency tools.";
    }
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([skill.id, skill.path, sourcePath, sourceFormat, raw, error]))
    .digest("hex");
  return skillMcpDependencySnapshotSchema.parse({
    skillId: skill.id,
    skillName: skill.name,
    skillPath: skill.path,
    sourcePath,
    sourceFormat,
    fingerprint,
    dependencies,
    ...(error ? { error } : {}),
  });
}
