// Host side of the extension allowlist (specs/extension-allowlist.md): the single writer of
// `~/.orvlet/cli/extension-allowlist.json`, and the startup filter for MCP servers the Host hands to
// an agent. Asynchronous I/O only.
import {
  EXTENSION_ALLOWLIST_VERSION,
  evaluateExtensionAllowlist,
  extensionAllowlistSchema,
  mcpServerAllowlistCandidate,
  serializeExtensionAllowlist,
  DEFAULT_EXTENSION_ALLOWLIST,
  type ExtensionAllowlist,
  type ExtensionAllowlistPolicy,
  type ExtensionAllowlistView,
  type OrvletAgentMcpServer,
} from "@orvlet/shared";
import { readExtensionAllowlistPolicy, resolveExtensionAllowlistPath } from "@orvlet/shared/node";
import { atomicWriteText } from "../fs/atomicFileUtils.js";

export interface ExtensionAllowlistSettingsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute file path. */
  settingsPath?: string;
}

export function createExtensionAllowlistAccess(options: ExtensionAllowlistSettingsOptions = {}) {
  const filePath = options.settingsPath ?? resolveExtensionAllowlistPath(options.env ?? process.env);
  let writeQueue: Promise<unknown> = Promise.resolve();

  async function view(): Promise<ExtensionAllowlistView> {
    const policy = await readExtensionAllowlistPolicy(filePath);
    return policy.state === "ok"
      ? { filePath, allowlist: policy.allowlist }
      : { filePath, allowlist: DEFAULT_EXTENSION_ALLOWLIST, error: policy.error };
  }

  return {
    filePath,
    get: view,
    policy: (): Promise<ExtensionAllowlistPolicy> => readExtensionAllowlistPolicy(filePath),

    async set(update: unknown): Promise<ExtensionAllowlistView> {
      const parsed = extensionAllowlistSchema.parse({
        ...(update && typeof update === "object" ? update : {}),
        version: EXTENSION_ALLOWLIST_VERSION,
      });
      // An invalid file may be replaced: Settings shows its error and the user saves a whole new
      // policy on purpose. While it is invalid everything is blocked, so replacing it is never a
      // silent weakening of a policy that was in force.
      const run = async (): Promise<ExtensionAllowlistView> => {
        const next: ExtensionAllowlist = parsed;
        await atomicWriteText(filePath, serializeExtensionAllowlist(next));
        return view();
      };
      const result = writeQueue.then(run, run);
      writeQueue = result.catch(() => undefined);
      return result;
    },
  };
}

/**
 * MCP servers a Host hands to an agent, without the ones the allowlist blocks (startup enforcement).
 * Each blocked server is reported with its reason.
 */
export function filterMcpServersByAllowlist(
  servers: readonly OrvletAgentMcpServer[],
  policy: ExtensionAllowlistPolicy,
  onBlocked?: (name: string, reason: string) => void,
): OrvletAgentMcpServer[] {
  return servers.filter((server) => {
    const decision = evaluateExtensionAllowlist(
      policy,
      mcpServerAllowlistCandidate(server.name, "command" in server ? server : { url: server.url }),
    );
    if (!decision.allowed) onBlocked?.(server.name, decision.reason);
    return decision.allowed;
  });
}
