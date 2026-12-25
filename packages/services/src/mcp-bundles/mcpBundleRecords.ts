// Records and pure helpers of the MCP bundle manager (specs/mcp-bundles.md).
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import type {
  McpBundleInstalledSummary,
  McpBundleManifest,
  McpBundleManifestSummary,
  McpBundlePathVariables,
  McpBundleSignature,
  McpBundleSource,
  McpBundleUserConfigValue,
} from "@orvlet/shared";

/** Stored per installed bundle in `{dataRoot}/mcp-bundles/installed.json`. Holds no secret. */
export interface McpBundleRecord {
  bundleId: string;
  serverName: string;
  manifest: McpBundleManifestSummary;
  signature: McpBundleSignature;
  source: McpBundleSource;
  sha256: string;
  installDir: string;
  installedAt: string;
  updatedAt: string;
  values: Record<string, McpBundleUserConfigValue>;
  secretKeys: string[];
  runtime?: { kind: "node" | "python" | "uv"; source: "built-in" | "path"; command: string; version?: string };
  /** The server launch Orvlet wrote (secrets as references); used to scope secret resolution. */
  launch: { command: string; args: string[]; env?: Record<string, string> };
}

export interface McpBundleRegistryFile {
  version: number;
  bundles: Record<string, McpBundleRecord>;
}

export function defaultPathVariables(): McpBundlePathVariables {
  const home = process.env.HOME?.trim() || homedir();
  return {
    home,
    desktop: join(home, "Desktop"),
    documents: join(home, "Documents"),
    downloads: join(home, "Downloads"),
    pathSeparator: sep,
  };
}

export function summarizeManifest(manifest: McpBundleManifest, manifestVersion: string): McpBundleManifestSummary {
  const clientConstraints = Object.fromEntries(
    Object.entries(manifest.compatibility ?? {}).filter(
      (entry): entry is [string, string] =>
        entry[0] !== "platforms" && entry[0] !== "runtimes" && typeof entry[1] === "string",
    ),
  );
  return {
    name: manifest.name,
    ...(manifest.display_name ? { displayName: manifest.display_name } : {}),
    version: manifest.version,
    manifestVersion: manifestVersion as McpBundleManifestSummary["manifestVersion"],
    description: manifest.description,
    ...(manifest.long_description ? { longDescription: manifest.long_description } : {}),
    author: {
      name: manifest.author.name,
      ...(manifest.author.email ? { email: manifest.author.email } : {}),
      ...(manifest.author.url ? { url: manifest.author.url } : {}),
    },
    ...(manifest.license ? { license: manifest.license } : {}),
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
    ...(manifest.repository?.url ? { repositoryUrl: manifest.repository.url } : {}),
    keywords: manifest.keywords ?? [],
    serverType: manifest.server.type,
    entryPoint: manifest.server.entry_point,
    tools: (manifest.tools ?? []).map((tool) => ({ name: tool.name, ...(tool.description ? { description: tool.description } : {}) })),
    toolsGenerated: manifest.tools_generated === true,
    prompts: (manifest.prompts ?? []).map((prompt) => ({
      name: prompt.name,
      ...(prompt.description ? { description: prompt.description } : {}),
    })),
    promptsGenerated: manifest.prompts_generated === true,
    privacyPolicies: manifest.privacy_policies ?? [],
    clientConstraints,
  };
}

export function toInstalledSummary(record: McpBundleRecord, registered: boolean): McpBundleInstalledSummary {
  return {
    bundleId: record.bundleId,
    serverName: record.serverName,
    name: record.manifest.name,
    ...(record.manifest.displayName ? { displayName: record.manifest.displayName } : {}),
    version: record.manifest.version,
    description: record.manifest.description,
    author: record.manifest.author.name,
    serverType: record.manifest.serverType,
    signature: record.signature,
    source: record.source,
    installDir: record.installDir,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
    ...(record.runtime
      ? {
          runtime: {
            kind: record.runtime.kind,
            source: record.runtime.source,
            ...(record.runtime.version ? { version: record.runtime.version } : {}),
          },
        }
      : {}),
    tools: record.manifest.tools.map((tool) => tool.name),
    registered,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function versionDirectoryName(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[.-]+/u, "").slice(0, 64) || "version";
}

/** Makes relative bundle paths absolute: servers start in the task's working directory. */
export async function absolutizeBundlePath(value: string, installDir: string): Promise<string> {
  const flag = /^(--?[A-Za-z0-9][\w.-]*=)(.+)$/u.exec(value);
  const prefix = flag?.[1] ?? "";
  const candidate = flag?.[2] ?? value;
  if (!candidate || candidate.startsWith("-") || isAbsolute(candidate) || candidate.includes("${")) return value;
  const normalized = candidate.replace(/^\.[\\/]/u, "");
  if (normalized.split(/[\\/]/u).some((part) => part === "..")) return value;
  const target = join(installDir, normalized);
  return (await exists(target)) ? `${prefix}${target}` : value;
}

