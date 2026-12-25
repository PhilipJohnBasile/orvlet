// A loaded skill's declared MCP servers (specs/skill-mcp-dependencies.md, "When a skill is used").
// Only server names are read; nothing in the declaration is run, contacted or written. The sidecar
// is untrusted metadata, so it is bounded and must stay inside the skill directory.
import { readSkillFile } from "../skills/mcp-skill-runtime.js";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { SKILL_MCP_SERVER_NAME, type SkillMcpDependencyNames } from "./skill-mcp-dependency-marker.js";

const MAX_SIDECAR_BYTES = 64 * 1024;
const MAX_DEPENDENCIES = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== "" && part !== ".." && !part.startsWith("../") && !isAbsolute(part);
}

/** Server names from the native sidecar (even when invalid), else the compatible one; null without either. */
export async function readSkillMcpDependencyNames(skillDirectory: string, signal?: AbortSignal): Promise<SkillMcpDependencyNames | null> {
  for (const source of ["agents/orvlet.yaml", "agents/openai.yaml"] as const) {
    const path = join(skillDirectory, source);
    const info = await lstat(path).catch(() => null);
    if (!info) continue;
    // The native file takes precedence even when it is invalid: from here on, this source decides.
    try {
      const root = await realpath(skillDirectory);
      const resolved = await realpath(path);
      if (!inside(root, resolved)) return { source, servers: [] };
      const target = info.isSymbolicLink() ? await stat(resolved) : info;
      if ((!target.isFile() && !target.isFIFO()) || target.size > MAX_SIDECAR_BYTES) return { source, servers: [] };
      const text = await readSkillFile(resolved, { maxBytes: MAX_SIDECAR_BYTES + 1, signal });
      if (Buffer.byteLength(text) > MAX_SIDECAR_BYTES) return { source, servers: [] };
      const parsed: unknown = parseYaml(text, { maxAliasCount: 16 });
      const tools = isRecord(parsed) && isRecord(parsed.dependencies) ? parsed.dependencies.tools : undefined;
      const servers: string[] = [];
      if (Array.isArray(tools)) {
        for (const entry of tools.slice(0, MAX_DEPENDENCIES)) {
          if (!isRecord(entry) || entry.type !== "mcp" || typeof entry.value !== "string") continue;
          if (SKILL_MCP_SERVER_NAME.test(entry.value) && !servers.includes(entry.value)) servers.push(entry.value);
        }
      }
      return { source, servers };
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "FifoReadTimeoutError")) throw error;
      return { source, servers: [] };
    }
  }
  return null;
}
