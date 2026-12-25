export type OrvletAgentBinaryKind = "native-binary";

export interface OrvletAgentRuntimeDescriptor {
  binaryKind: OrvletAgentBinaryKind;
  binaryEnvVar: string;
  bundledResourceDir: string;
  version: string;
  spawnArgs: string[];
  nativeConfigDir: string;
  nativeConfigFileName: string;
  missingBinaryMessage: string;
  resolveEntrySegments(platform: string): string[];
  /**
   * The packaged agent JS bundle (orvlet.cjs) is placed into resources/orvlet and executed directly by the app's embedded
   * Electron Node runtime (ELECTRON_RUN_AS_NODE), avoiding a separate packaged Node binary.
   * This is only the JS entry file name; it is platform-independent (the counterpart of resolveEntrySegments for the native binary).
   */
  nodeBundleEntryFile: string;
  resolveNodeBundleSegments(): string[];
}

export function resolvePlatformBinaryName(binaryName: string, _platform: string): string {
  return binaryName;
}

export const ORVLET_AGENT_RUNTIME: OrvletAgentRuntimeDescriptor = {
  binaryKind: "native-binary",
  binaryEnvVar: "ORVLET_AGENT_BINARY_PATH",
  bundledResourceDir: "orvlet",
  version: "0.13.3",
  spawnArgs: ["app-server", "--stdio"],
  nativeConfigDir: ".orvlet/cli",
  nativeConfigFileName: "config.json",
  missingBinaryMessage:
    "[Orvlet Agent] The agent binary was not found. Set ORVLET_AGENT_BINARY_PATH, or prepare the agent runtime assets first.",
  resolveEntrySegments: (platform) => [resolvePlatformBinaryName("orvlet-agent", platform)],
  nodeBundleEntryFile: "orvlet.cjs",
  resolveNodeBundleSegments() {
    return [this.nodeBundleEntryFile];
  },
};

export function getOrvletAgentRuntime(): OrvletAgentRuntimeDescriptor {
  return ORVLET_AGENT_RUNTIME;
}
