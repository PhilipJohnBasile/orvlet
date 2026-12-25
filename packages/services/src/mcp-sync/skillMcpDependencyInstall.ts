import {
  skillMcpDependencySnapshotSchema,
  skillMcpDependencyInstallRequestSchema,
  skillMcpDependencyInstallResultSchema,
  type SkillMcpDependencyReadRequest,
  type SkillMcpDependencySnapshot,
  type SkillMcpDependencyInstallRequest,
  type McpServerConfig,
} from "@orvlet/shared";

export type SkillDependencyReadPort = (
  request: SkillMcpDependencyReadRequest,
) => Promise<SkillMcpDependencySnapshot>;

/** Admission delegates all accepted writes to the existing MCP configuration owner. */
export function createSkillMcpDependencyInstaller(ports: {
  read?: SkillDependencyReadPort;
  persist: (
    request: SkillMcpDependencyInstallRequest,
    name: string,
    config: McpServerConfig,
    assertCurrent: () => Promise<void>,
  ) => Promise<string>;
}) {
  return async (input: SkillMcpDependencyInstallRequest) => {
    const request = skillMcpDependencyInstallRequestSchema.parse(input);
    if (!ports.read) throw new Error("Skill dependency installation is unavailable on this Host.");
    const read = ports.read;
    const resolve = async () => {
      const snapshot = skillMcpDependencySnapshotSchema.parse(
        await read({
          workspacePath: request.workspacePath,
          workspaceIdentity: request.workspaceIdentity,
          skillId: request.skillId,
        }),
      );
      if (snapshot.skillId !== request.skillId || snapshot.fingerprint !== request.fingerprint)
        throw new Error(
          "The skill dependency source changed. Refresh and review it again before installing.",
        );
      const dependency = snapshot.dependencies.find((entry) => entry.id === request.dependencyId);
      if (snapshot.error || !dependency?.config || dependency.error)
        throw new Error("This skill dependency is invalid or unsupported and cannot be installed.");
      return dependency;
    };
    const reviewed = await resolve();
    const config = { ...reviewed.config, enabled: false };
    const configPath = await ports.persist(request, reviewed.name, config, async () => {
      const current = await resolve();
      if (
        current.name !== reviewed.name ||
        JSON.stringify(current.config) !== JSON.stringify(reviewed.config)
      )
        throw new Error(
          "The reviewed dependency is no longer current. Refresh and review it again.",
        );
    });
    return skillMcpDependencyInstallResultSchema.parse({
      name: reviewed.name,
      scope: request.scope,
      enabled: false,
      configPath,
    });
  };
}
