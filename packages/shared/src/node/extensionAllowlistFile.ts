// Reads the extension allowlist file (specs/extension-allowlist.md) for enforcement. Readers only:
// the local Host is the single writer (ISystemService.setExtensionAllowlist). Asynchronous I/O.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  EXTENSION_ALLOWLIST_PATH_SEGMENTS,
  evaluateExtensionAllowlist,
  extensionAllowlistPolicyFromRead,
  mcpServerAllowlistCandidate,
  type ExtensionAllowlistPolicy,
} from "../extension-allowlist.js";

/**
 * Install-time check of an MCP server entry about to be written (Host and the desktop's local MCP
 * writer). Throws the plain-English reason when the allowlist blocks it.
 */
export async function assertMcpServerInstallAllowed(
  name: string,
  config: { command?: unknown; args?: unknown; url?: unknown },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const policy = await readExtensionAllowlistPolicy(resolveExtensionAllowlistPath(env));
  const decision = evaluateExtensionAllowlist(policy, mcpServerAllowlistCandidate(name, config));
  if (!decision.allowed) throw new Error(decision.reason);
}

export function resolveExtensionAllowlistPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ...EXTENSION_ALLOWLIST_PATH_SEGMENTS);
}

/** Missing file → allow everything; unreadable or invalid → a policy that blocks everything. */
export async function readExtensionAllowlistPolicy(filePath: string): Promise<ExtensionAllowlistPolicy> {
  try {
    return extensionAllowlistPolicyFromRead({ kind: "text", text: await readFile(filePath, "utf8") });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return extensionAllowlistPolicyFromRead({ kind: "missing" });
    return extensionAllowlistPolicyFromRead({
      kind: "unreadable",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
