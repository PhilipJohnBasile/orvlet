export type RuntimeToolId = "bfs" | "ripgrep" | "ugrep";

export interface RuntimeToolRuntimeDescriptor {
  binaryEnvVar: string;
  bundledResourceDir: string;
  resolveEntrySegments(platform: string): string[];
}

export interface RemoteRuntimeToolDescriptor extends RuntimeToolRuntimeDescriptor {
  versions: Readonly<Partial<Record<string, string>>>;
}

export interface ResolvedRemoteRuntimeTool {
  toolId: RuntimeToolId;
  runtime: RemoteRuntimeToolDescriptor;
  version: string;
}

function resolvePlatformBinaryName(binaryName: string, _platform: string): string {
  return binaryName;
}

export const RUNTIME_TOOL_RUNTIME: Record<RuntimeToolId, RuntimeToolRuntimeDescriptor> = {
  bfs: {
    binaryEnvVar: "ORVLET_BFS_BINARY",
    bundledResourceDir: "bfs",
    resolveEntrySegments: (platform) => [resolvePlatformBinaryName("bfs", platform)],
  },
  ripgrep: {
    binaryEnvVar: "ORVLET_RG_BINARY",
    bundledResourceDir: "ripgrep",
    resolveEntrySegments: (platform) => [resolvePlatformBinaryName("rg", platform)],
  },
  ugrep: {
    binaryEnvVar: "ORVLET_UGREP_BINARY",
    bundledResourceDir: "ugrep",
    resolveEntrySegments: (platform) => [resolvePlatformBinaryName("ugrep", platform)],
  },
};

export const REMOTE_RUNTIME_TOOL_RUNTIME = {
  bfs: {
    ...RUNTIME_TOOL_RUNTIME.bfs,
    versions: {
      linux: "v4.1.1-2",
    },
  },
  ripgrep: {
    ...RUNTIME_TOOL_RUNTIME.ripgrep,
    versions: {
      darwin: "v13.0.0-10",
      linux: "v14.1.1-1",
    },
  },
  ugrep: {
    ...RUNTIME_TOOL_RUNTIME.ugrep,
    versions: {
      linux: "v7.8.4-1",
    },
  },
} as const satisfies Record<RuntimeToolId, RemoteRuntimeToolDescriptor>;

export function getRemoteRuntimeToolsForPlatform(platform: string): ResolvedRemoteRuntimeTool[] {
  // Linux remote has been cut native-search Three tools, but Darwin Still dependent legacy rg13.
  // Installation collections must be analyzed according to the target platform and cannot cover each other with a global version of the two release chains.
  return (
    Object.entries(REMOTE_RUNTIME_TOOL_RUNTIME) as Array<
      [RuntimeToolId, RemoteRuntimeToolDescriptor]
    >
  ).flatMap(([toolId, runtime]) => {
    const version = runtime.versions[platform];
    return version ? [{ toolId, runtime, version }] : [];
  });
}

export function getRuntimeToolRuntime(toolId: RuntimeToolId): RuntimeToolRuntimeDescriptor {
  return RUNTIME_TOOL_RUNTIME[toolId];
}
