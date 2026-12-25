// Server table for the editor pool (specs/lsp.md, "Editor language servers"): built-in detection,
// the user file and the project file's restricted fields. Plugin servers are the agent's only.
import {
  BUILTIN_LSP_SERVERS,
  builtinLayer,
  mergeLspLayers,
  type LspConfigLayer,
  type MergedLspConfig,
} from "@orvlet/shared/language-servers";
import { ExecutableLocator, projectLspConfigPath, readLspConfigFile } from "@orvlet/shared/language-servers-node";

export interface ResolvedEditorServerTable {
  merged: MergedLspConfig;
  /** Built-in name → the executable found on PATH. */
  detected: Map<string, string>;
  /** Server names the user file disables. */
  disabledByUser: Set<string>;
  /** Names the user file declares (with or without a command). */
  userNames: Set<string>;
}

export class EditorServerTable {
  readonly locator: ExecutableLocator;

  constructor(
    private readonly userConfigPath: () => string,
    env: NodeJS.ProcessEnv,
    searchDirectories?: readonly string[],
  ) {
    this.locator = new ExecutableLocator(env, searchDirectories);
  }

  async resolve(workspacePath?: string): Promise<ResolvedEditorServerTable> {
    const detected = new Map<string, string>();
    for (const server of BUILTIN_LSP_SERVERS) {
      for (const binary of server.binaries) {
        const found = await this.locator.find(binary);
        if (found) {
          detected.set(server.name, found);
          break;
        }
      }
    }
    const layers: LspConfigLayer[] = [builtinLayer(detected)];
    const warnings: string[] = [];
    const disabledByUser = new Set<string>();
    const userNames = new Set<string>();
    const user = await readLspConfigFile(this.userConfigPath(), "user");
    warnings.push(...user.warnings);
    if (user.layer) {
      layers.push(user.layer);
      for (const [name, entry] of Object.entries(user.layer.servers)) {
        userNames.add(name);
        if (entry.disabled === true) disabledByUser.add(name);
      }
    }
    if (workspacePath) {
      const project = await readLspConfigFile(projectLspConfigPath(workspacePath), "project");
      warnings.push(...project.warnings);
      if (project.layer) layers.push(project.layer);
    }
    const merged = mergeLspLayers(layers);
    // A configured command is a name or a path; resolve it the same way as the built-ins.
    const resolvedServers = [];
    for (const spec of merged.servers) {
      const executable = await this.locator.find(spec.command);
      if (!executable) {
        if (spec.source !== "builtin") merged.warnings.push(`LSP server ${spec.name}: ${spec.command} was not found`);
        continue;
      }
      resolvedServers.push({ ...spec, command: executable });
    }
    const byExtension = new Map<string, (typeof resolvedServers)[number]>();
    for (const spec of resolvedServers) {
      for (const extension of Object.keys(spec.extensionToLanguage)) {
        if (!byExtension.has(extension)) byExtension.set(extension, spec);
      }
    }
    return {
      merged: { ...merged, servers: resolvedServers, byExtension, warnings: [...warnings, ...merged.warnings] },
      detected,
      disabledByUser,
      userNames,
    };
  }
}
