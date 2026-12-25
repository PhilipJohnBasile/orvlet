// Settings page Plugin Management thin service implementation — plugins/* is the only consumer of the old protocol on the host side.
// Plugin install / marketplace / enable all originate from the orvlet-cli process (it reads and writes the ~/.orvlet plugin directory and hot-updates).
// the operation), the host does not copy, so it is kept in the agent protocol response; the value is no longer touched by the UI layer
// IOrvletAgentService: these scattered cases consumed from the UI are centralized in this file.
import { BUILT_IN_MCP_SERVER_NAMES } from "@orvlet/shared/agent-profiles";
import {
  createPluginDatabaseHelper,
  pluginDatabasePath,
  type PluginDatabaseHelper,
} from "@orvlet/shared/node/plugin-database";
import { modelVisibleMcpServerName, type PluginSurfaceCapability } from "@orvlet/shared/plugin-surfaces";
import {
  callPluginAnswerFunction,
  pluginAnswerFunctionReference,
  readPluginAnswerFunctionTable,
  type PluginAnswerFunctionEntry,
} from "@orvlet/shared/plugin-answer-functions";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";
import {
  fetchOpenVsxAddonPackage,
  fetchOpenVsxThemePackage,
  searchOpenVsxAddons,
  searchOpenVsxThemes,
  type OpenVsxDependencies,
} from "../open-vsx/openVsxThemes.js";
import { createEditorAddonStore } from "../editor-addons/editorAddonStore.js";
import type { ForeignExtensionOperations } from "@orvlet/shared/foreign-extension-contract";
import type { IPluginManagementService } from "./pluginManagement.js";
import { readPluginThemes } from "./pluginThemes.js";
import { readPluginSurfaceContent, readPluginSurfaces, runPluginStorage } from "./pluginSurfaces.js";

interface PluginManagementServiceDependencies {
  orvletAgentService: Pick<
    IOrvletAgentService,
    | "listPlugins"
    | "getPluginReferenceCatalog"
    | "getPluginsOverview"
    | "addPluginMarketplace"
    | "removePluginMarketplace"
    | "restoreDefaultPluginMarketplaces"
    | "updatePluginMarketplace"
    | "installPlugin"
    | "cancelPluginOperation"
    | "uninstallPlugin"
    | "updatePlugin"
    | "restoreBuiltinPlugin"
    | "configurePlugin"
    | "resetPluginConfig"
    | "validatePlugin"
    | "describePlugin"
    | "setPluginEnabled"
  >;
  /** Where plugin storage files live (specs/plugin-surfaces.md); storage is off without it. */
  pluginStorageRootDir?: () => string;
  /**
   * The user's own MCP server names (user and workspace configuration) for a workspace. A plugin
   * server with one of these names is not the plugin's (specs/plugin-surfaces.md); without this
   * reader no MCP server counts as a plugin's own (fail closed).
   */
  userMcpServerNames?: (params: { workspacePath: string; workspaceIdentity?: string }) => Promise<readonly string[]>;
  /**
   * Runs plugin database statements (specs/plugin-surfaces.md, "Plugin database"); defaults to one
   * helper process for this Host, started on the first statement.
   */
  pluginDatabaseHelper?: PluginDatabaseHelper;
  /** Network access for the explicit Open VSX theme operations; they are absent without it. */
  openVsx?: OpenVsxDependencies;
  /** Where installed editor add-ons (grammars, file icon themes) live; the store is off without it. */
  editorAddonsRootDir?: () => string;
  /** Sandboxed VS Code extension commands (row 1611 class 2); absent without them. */
  foreignExtensions?: ForeignExtensionOperations;
}

const PLUGIN_NOT_ENABLED = "This plugin is not enabled.";
/** The Host's refusal of a storage operation for a surface that did not declare `storage`. */
export const PLUGIN_SURFACE_STORAGE_UNDECLARED = "This plugin surface did not declare storage.";
/** The Host's refusal of a database statement for a surface that did not declare `database`. */
export const PLUGIN_SURFACE_DATABASE_UNDECLARED = "This plugin surface did not declare database.";

export function createPluginManagementService(
  dependencies: PluginManagementServiceDependencies,
): IPluginManagementService {
  const agent = dependencies.orvletAgentService;
  const editorAddons = dependencies.editorAddonsRootDir ? createEditorAddonStore(dependencies.editorAddonsRootDir) : null;
  const enabledPlugins = async (params: Parameters<typeof agent.listPlugins>[0]) =>
    (await agent.listPlugins(params)).plugins.filter((plugin) => plugin.enabled && plugin.packageStatus !== "missing");
  type EnabledPlugin = Awaited<ReturnType<typeof enabledPlugins>>[number];
  const listedPlugins = async (params: Parameters<typeof agent.listPlugins>[0]) => {
    const listed = await agent.listPlugins(params);
    return {
      plugins: listed.plugins.filter((plugin) => plugin.enabled && plugin.packageStatus !== "missing"),
      nonPluginMcpServerNames: listed.nonPluginMcpServerNames,
    };
  };
  /** Answer-card functions of one enabled plugin, re-validated from the manifest summary. */
  const pluginAnswerFunctions = (plugin: EnabledPlugin): PluginAnswerFunctionEntry[] => {
    const summaries = plugin.answerCardFunctions ?? [];
    return summaries.map((summary) => {
      const reference = pluginAnswerFunctionReference(plugin.id, summary.name);
      if (summary.error) {
        return { ...summary, pluginId: plugin.id, pluginName: plugin.name, reference };
      }
      return {
        pluginId: plugin.id,
        pluginName: plugin.name,
        reference,
        name: summary.name,
        description: summary.description,
        arguments: summary.arguments,
        returns: summary.returns,
        ...(summary.format ? { format: summary.format } : {}),
        ...(summary.body === undefined ? {} : { body: summary.body }),
      };
    });
  };
  /**
   * The MCP servers that actually run as each installed plugin's own (found by its unique id): a
   * name the user's configuration, a built-in server or another enabled plugin also defines is not
   * the plugin's, because that definition wins at run time.
   */
  const ownMcpServers = async (
    params: { workspacePath: string; workspaceIdentity?: string },
    plugins: readonly EnabledPlugin[],
    agentNames: readonly string[] | undefined,
  ): Promise<Map<string, string[]>> => {
    let userNames: readonly string[] | undefined;
    try {
      const hostNames = await dependencies.userMcpServerNames?.(params);
      // The agent's list (the CLI config loader, repository root down) is required; the Host's own
      // reading of the settings files adds to it.
      userNames = agentNames && hostNames ? [...agentNames, ...hostNames] : undefined;
    } catch {
      userNames = undefined;
    }
    const own = new Map<string, string[]>();
    if (!userNames) {
      for (const plugin of plugins) own.set(plugin.id, []);
      return own;
    }
    // Compared in the model-visible form the tool names carry: `weather.api` and `weather_api` collide.
    const visible = modelVisibleMcpServerName;
    const taken = new Set([...userNames, ...BUILT_IN_MCP_SERVER_NAMES].map(visible));
    const counts = new Map<string, number>();
    for (const plugin of plugins) {
      for (const name of new Set(plugin.mcpServerNames.map(visible))) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const plugin of plugins) {
      const ownVisible = plugin.mcpServerNames.map(visible);
      own.set(
        plugin.id,
        plugin.mcpServerNames.filter(
          (name, index) =>
            !taken.has(visible(name)) &&
            counts.get(visible(name)) === 1 &&
            ownVisible.indexOf(visible(name)) === index,
        ),
      );
    }
    return own;
  };
  /** One offered surface of an enabled plugin: its HTML and declared capabilities. */
  const readSurfaceContent = async (
    params: { workspacePath: string; workspaceIdentity?: string },
    pluginId: string,
    kind: unknown,
    id: unknown,
  ) => {
    const { plugins, nonPluginMcpServerNames } = await listedPlugins(params);
    const plugin = plugins.find((entry) => entry.id === pluginId);
    if (!plugin) throw new Error(PLUGIN_NOT_ENABLED);
    if ((kind !== "panel" && kind !== "view" && kind !== "viewer") || typeof id !== "string") {
      throw new Error("Unknown plugin surface.");
    }
    const own = await ownMcpServers(params, plugins, nonPluginMcpServerNames);
    const surfacePlugin = { id: plugin.id, name: plugin.name, rootPath: plugin.rootPath, mcpServerNames: own.get(plugin.id) ?? [] };
    return readPluginSurfaceContent(surfacePlugin, kind, id);
  };
  /**
   * Refuses an operation unless that surface of the enabled plugin is offered and declares the
   * capability. The declaration is read again by this Host for every operation
   * (specs/plugin-surfaces.md, "Declared capabilities"); the renderer's copy grants nothing.
   */
  const assertSurfaceDeclares = async (
    params: { workspacePath: string; workspaceIdentity?: string },
    pluginId: string,
    surface: unknown,
    capability: PluginSurfaceCapability,
    undeclared: string,
  ) => {
    if (typeof surface !== "object" || surface === null) throw new Error("Unknown plugin surface.");
    const { kind, id } = surface as { kind?: unknown; id?: unknown };
    let capabilities;
    try {
      ({ capabilities } = await readSurfaceContent(params, pluginId, kind, id));
    } catch (error) {
      if (error instanceof Error && error.message === PLUGIN_NOT_ENABLED) throw error;
      throw new Error(undeclared);
    }
    if (!capabilities.includes(capability)) throw new Error(undeclared);
  };
  let databaseHelper = dependencies.pluginDatabaseHelper;
  return {
    listPlugins: (params) => agent.listPlugins(params),
    getPluginReferenceCatalog: (params) => agent.getPluginReferenceCatalog(params),
    getPluginsOverview: (params) => agent.getPluginsOverview(params),
    addPluginMarketplace: (params) => agent.addPluginMarketplace(params),
    removePluginMarketplace: (params) => agent.removePluginMarketplace(params),
    restoreDefaultPluginMarketplaces: (params) => agent.restoreDefaultPluginMarketplaces(params),
    updatePluginMarketplace: (params) => agent.updatePluginMarketplace(params),
    installPlugin: (params) => agent.installPlugin(params),
    cancelPluginOperation: (params) => agent.cancelPluginOperation(params),
    uninstallPlugin: (params) => agent.uninstallPlugin(params),
    updatePlugin: (params) => agent.updatePlugin(params),
    restoreBuiltinPlugin: (params) => agent.restoreBuiltinPlugin(params),
    configurePlugin: (params) => agent.configurePlugin(params),
    resetPluginConfig: (params) => agent.resetPluginConfig(params),
    validatePlugin: (params) => agent.validatePlugin(params),
    describePlugin: (params) => agent.describePlugin(params),
    setPluginEnabled: (params) => agent.setPluginEnabled(params),
    listPluginSurfaces: async (params) => {
      const surfaces = [];
      const { plugins, nonPluginMcpServerNames } = await listedPlugins(params);
      const own = await ownMcpServers(params, plugins, nonPluginMcpServerNames);
      for (const plugin of plugins) {
        surfaces.push(
          ...(await readPluginSurfaces({
            id: plugin.id,
            name: plugin.name,
            rootPath: plugin.rootPath,
            mcpServerNames: own.get(plugin.id) ?? [],
          })),
        );
      }
      return { surfaces };
    },
    readPluginSurface: async ({ pluginId, kind, id, ...params }) =>
      readSurfaceContent(params, pluginId, kind, id),
    listPluginAnswerFunctions: async (params) => {
      const { plugins } = await listedPlugins(params);
      return { functions: plugins.flatMap(pluginAnswerFunctions) };
    },
    callPluginAnswerFunction: async ({ pluginId, name, arguments: args, ...params }) => {
      const listed = await agent.listPlugins(params);
      const any = listed.plugins.find((plugin) => plugin.id === pluginId);
      if (!any || !any.enabled || any.packageStatus === "missing") throw new Error(PLUGIN_NOT_ENABLED);
      const summary = (any.answerCardFunctions ?? []).find((entry) => entry.name === name && !entry.error);
      if (!summary) throw new Error("Unknown plugin answer function.");
      const table = readPluginAnswerFunctionTable([
        {
          name: summary.name,
          description: summary.description,
          arguments: summary.arguments,
          returns: summary.returns,
          ...(summary.format ? { format: summary.format } : {}),
          body: summary.body,
        },
      ]);
      const entry = table.functions[0];
      if (!entry) throw new Error(table.problems[0]?.error ?? "Unknown plugin answer function.");
      if (!Array.isArray(args)) throw new Error("Arguments must be an array.");
      const outcome = callPluginAnswerFunction(entry, args);
      if (!outcome.ok) throw new Error(outcome.reason);
      return { value: outcome.result.value, text: outcome.result.text };
    },
    pluginStorage: async ({ pluginId, surface, request, ...params }) => {
      const rootDir = dependencies.pluginStorageRootDir?.();
      if (!rootDir) throw new Error("Plugin storage is not available on this host.");
      await assertSurfaceDeclares(params, pluginId, surface, "storage", PLUGIN_SURFACE_STORAGE_UNDECLARED);
      return runPluginStorage(rootDir, pluginId, request);
    },
    // The plugin's own SQLite database (specs/plugin-surfaces.md, "Plugin database"): the renderer
    // names the plugin and surface it opened; the statement runs in this Host's helper process.
    pluginDatabase: async ({ pluginId, surface, request, ...params }) => {
      const rootDir = dependencies.pluginStorageRootDir?.();
      if (!rootDir) throw new Error("Plugin databases are not available on this host.");
      await assertSurfaceDeclares(params, pluginId, surface, "database", PLUGIN_SURFACE_DATABASE_UNDECLARED);
      databaseHelper ??= createPluginDatabaseHelper();
      return databaseHelper.run(pluginDatabasePath(rootDir, pluginId), request);
    },
    ...dependencies.foreignExtensions,
    ...(dependencies.openVsx
      ? {
          searchOpenVsxThemes: (request) => searchOpenVsxThemes(dependencies.openVsx!, request),
          fetchOpenVsxThemePackage: (request) => fetchOpenVsxThemePackage(dependencies.openVsx!, request),
          searchOpenVsxAddons: (request) => searchOpenVsxAddons(dependencies.openVsx!, request),
          fetchOpenVsxAddonPackage: (request) => fetchOpenVsxAddonPackage(dependencies.openVsx!, request),
        }
      : {}),
    // Installed syntax grammars and file icon themes (specs/cross-editor-compatibility.md, "Editor add-on owner").
    ...(editorAddons
      ? {
          listEditorAddons: () => editorAddons.list(),
          readEditorAddon: ({ id }) => editorAddons.read(id),
          installEditorAddon: ({ addon }) => editorAddons.install(addon),
          removeEditorAddon: ({ id }) => editorAddons.remove(id),
          setActiveFileIconTheme: ({ id }) => editorAddons.setActiveIconTheme(id),
        }
      : {}),
    listPluginThemes: async (params) => {
      const listed = await agent.listPlugins(params);
      const themes = [];
      for (const plugin of listed.plugins) {
        if (!plugin.enabled || plugin.packageStatus === "missing") continue;
        themes.push(...(await readPluginThemes({ id: plugin.id, name: plugin.name, rootPath: plugin.rootPath })));
      }
      return { themes };
    },
  };
}
