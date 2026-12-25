import type { McpPort, McpSkillListing } from "@orvlet/contracts";
import type { PoolEntry } from "./pool-types.js";

/**
 * Forwarding helpers for MCP 2.x prompts, completions, and SEP-2640 skills on a leased pool port.
 * All calls route strictly through the session's leased entry; never creates a new connection.
 */
export function createPooledMcp2xPortMethods(input: {
  entries: ReadonlyMap<string, PoolEntry>;
  leased: ReadonlyMap<string, string>;
  requireEntry: (serverName: string) => PoolEntry;
}): Pick<
  McpPort,
  | "getPrompt"
  | "complete"
  | "listSkillServers"
  | "listSkills"
  | "getSkill"
  | "readSkillFile"
  | "readSkillDirectory"
> {
  const { entries, leased, requireEntry } = input;
  const listSkillServers = async (): Promise<string[]> => {
    const names: string[] = [];
    for (const [serverName, key] of leased) {
      const entry = entries.get(key);
      if (entry?.adapter.listSkillServers && (await entry.adapter.listSkillServers()).includes(serverName)) {
        names.push(serverName);
      }
    }
    return names;
  };
  return {
    async getPrompt(request, promptOptions) {
      const adapter = requireEntry(request.serverName).adapter;
      if (!adapter.getPrompt) throw new Error("MCP prompts/get is not supported");
      return await adapter.getPrompt(request, promptOptions);
    },
    async complete(request, completeOptions) {
      const adapter = requireEntry(request.serverName).adapter;
      return adapter.complete ? await adapter.complete(request, completeOptions) : { supported: false, values: [] };
    },
    listSkillServers,
    async listSkills(request = {}, listOptions) {
      const names = request.serverName ? [request.serverName] : await listSkillServers();
      const listing: McpSkillListing = { skills: [], errors: [] };
      for (const serverName of names) {
        const key = leased.get(serverName);
        const adapter = key ? entries.get(key)?.adapter : undefined;
        if (!adapter?.listSkills) {
          listing.errors.push({ serverName, error: "The server is not connected" });
          continue;
        }
        const result = await adapter.listSkills(
          { serverName, ...(request.cursor ? { cursor: request.cursor } : {}) },
          listOptions,
        );
        listing.skills.push(...result.skills);
        listing.errors.push(...result.errors);
        if (request.serverName) {
          if (result.nextCursor !== undefined) listing.nextCursor = result.nextCursor;
          if (result.ttlMs !== undefined) listing.ttlMs = result.ttlMs;
          if (result.cacheScope !== undefined) listing.cacheScope = result.cacheScope;
        }
      }
      return listing;
    },
    async getSkill(request, skillOptions) {
      const adapter = requireEntry(request.serverName).adapter;
      if (!adapter.getSkill) throw new Error("MCP skills are not supported");
      return await adapter.getSkill(request, skillOptions);
    },
    async readSkillFile(request, skillOptions) {
      const adapter = requireEntry(request.serverName).adapter;
      if (!adapter.readSkillFile) throw new Error("MCP skills are not supported");
      return await adapter.readSkillFile(request, skillOptions);
    },
    async readSkillDirectory(request, skillOptions) {
      const adapter = requireEntry(request.serverName).adapter;
      return adapter.readSkillDirectory
        ? await adapter.readSkillDirectory(request, skillOptions)
        : { supported: false, resources: [] };
    },
  };
}
