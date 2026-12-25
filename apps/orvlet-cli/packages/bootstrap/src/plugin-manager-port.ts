// PluginManager host port (specs/plugin-manager-tool.md): the same plugin functions and storage
// lock as Settings → Plugins. list, search and plan read local state only; apply recomputes the
// plan and refuses when it differs from the one the user approved.
import {
  loadMarketplaceManifestSync,
  previewMarketplacePlugin,
} from "@orvlet/adapters/plugins";
import {
  PluginManagerError,
  type Logger,
  type PluginChangePlan,
  type PluginManagerChangeAction,
  type PluginManagerPort,
  type PluginPlanEntry,
  type PluginManagerContentReview,
} from "@orvlet/contracts";
import {
  contentReviewApprovalSummary,
  describeMarketplaceSource,
  digestOf,
  entryFromMetadata,
  entryFromPreview,
  isVisible,
  parsePluginId,
  REMOTE_NOTE,
} from "./plugin-manager-projections.js";
import { withPluginStorageLock } from "./lib/plugin-storage-lock.js";
import {
  getOrvletPluginsOverview,
  installOrvletMarketplacePlugin,
  listOrvletPlugins,
  resolveOrvletPluginStorageRoot,
  setOrvletPluginEnabled,
  uninstallOrvletMarketplacePlugin,
  type OrvletMarketplaceSummaryData,
} from "./plugins.js";

const MAX_SEARCH_RESULTS = 30;
const MAX_CLOSURE = 50;
const pendingInstallReviews = new Map<string, PluginManagerContentReview>();

function reviewKey(workingDirectory: string, plugin: string): string {
  return JSON.stringify([workingDirectory, plugin]);
}

export interface PluginManagerPortOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /**
   * The session's plugin storage root. A runtime started with `--config storage.dir=…` (for
   * example an evaluation condition) must list, search and change that storage, not the default.
   */
  pluginStorageRoot?: string;
}

export function createPluginManagerPort(options: PluginManagerPortOptions = {}): PluginManagerPort {
  const context = (workingDirectory: string) => ({
    workingDirectory,
    ...(options.env ? { env: options.env } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.pluginStorageRoot ? { pluginStorageRoot: options.pluginStorageRoot } : {}),
  });

  function marketplaceSources(marketplaces: OrvletMarketplaceSummaryData[]): Map<string, string> {
    return new Map(marketplaces.map((marketplace) => [marketplace.id, describeMarketplaceSource(marketplace.source)]));
  }

  /** Dependency closure from the marketplace copies on this machine, like the installer walks it. */
  function closureOf(storageRoot: string, root: { name: string; marketplace: string }): string[] {
    const rootManifest = loadMarketplaceManifestSync(storageRoot, root.marketplace);
    const cross = new Set(rootManifest?.allowCrossMarketplaceDependenciesOn ?? []);
    const closure: string[] = [];
    const visiting: string[] = [];
    const visited = new Set<string>();
    const walk = (id: string) => {
      const { name, marketplace } = parsePluginId(id);
      if (marketplace !== root.marketplace && !cross.has(marketplace)) {
        throw new PluginManagerError(`Cross-marketplace dependency is blocked: ${id}`);
      }
      if (visiting.includes(id)) throw new PluginManagerError(`Plugin dependency cycle: ${[...visiting, id].join(" -> ")}`);
      if (visited.has(id)) return;
      const manifest = loadMarketplaceManifestSync(storageRoot, marketplace);
      if (!manifest) {
        throw new PluginManagerError(`Marketplace ${marketplace} is not on this Mac yet. The user can refresh it in Settings → Plugins.`);
      }
      const entry = manifest.plugins.find((candidate) => candidate.name === name);
      if (!entry) throw new PluginManagerError(`Plugin not found: ${id}. Use action "search" to find plugins.`);
      visiting.push(id);
      for (const dependency of entry.dependencies ?? []) walk(dependency.includes("@") ? dependency : `${dependency}@${marketplace}`);
      visiting.pop();
      visited.add(id);
      if (closure.length >= MAX_CLOSURE) throw new PluginManagerError("The plugin has too many dependencies.");
      closure.push(id);
    };
    walk(`${root.name}@${root.marketplace}`);
    return closure;
  }

  async function plan(input: {
    workingDirectory: string;
    action: PluginManagerChangeAction;
    plugin: string;
  }): Promise<PluginChangePlan> {
    const { name, marketplace } = parsePluginId(input.plugin);
    const id = `${name}@${marketplace}`;
    const storageRoot = resolveOrvletPluginStorageRoot(context(input.workingDirectory));
    const overview = getOrvletPluginsOverview(context(input.workingDirectory));
    const sources = marketplaceSources(overview.marketplaces);
    const loaded = listOrvletPlugins(context(input.workingDirectory)).plugins.find((plugin) => plugin.id === id);
    const installedRecord = overview.installedPlugins.find((plugin) => plugin.id === id);
    const isInstalled = Boolean(loaded ?? installedRecord);
    const enabled = loaded?.enabled ?? installedRecord?.enabled ?? false;
    const finish = (fields: Omit<PluginChangePlan, "digest">): PluginChangePlan => {
      const pending = input.action === "install" ? pendingInstallReviews.get(reviewKey(input.workingDirectory, id)) : undefined;
      const fieldsWithReview = pending && pending.expiresAt > Date.now()
        ? {
            ...fields,
            summary: `${fields.summary}${contentReviewApprovalSummary(pending)}`,
            contentReview: pending,
          }
        : fields;
      return { ...fieldsWithReview, digest: digestOf(fieldsWithReview) };
    };
    const currentEntry = (): PluginPlanEntry => {
      const preview = previewMarketplacePlugin({ storageRoot, marketplace, name });
      if (preview) {
        return entryFromPreview({ id, marketplace, marketplaceSource: sources.get(marketplace), preview, installed: isInstalled, enabled });
      }
      if (loaded) return entryFromMetadata(loaded, sources.get(marketplace));
      throw new PluginManagerError(`Plugin is not installed: ${id}`);
    };

    if (input.action === "install") {
      if (isInstalled) {
        return finish({ action: "install", plugin: id, noChange: true, summary: `${id} is already installed.`, plugins: [currentEntry()] });
      }
      const available =
        overview.availablePlugins.some((plugin) => plugin.id === id) ||
        overview.restorableBuiltins.some((plugin) => plugin.id === id);
      if (!available || !isVisible(id)) {
        throw new PluginManagerError(`Plugin not found: ${id}. Use action "search" to find plugins in the added marketplaces.`);
      }
      const plugins = closureOf(storageRoot, { name, marketplace }).map((memberId) => {
        const member = parsePluginId(memberId);
        const memberLoaded = memberId === id ? undefined : overview.installedPlugins.find((plugin) => plugin.id === memberId);
        const preview = previewMarketplacePlugin({ storageRoot, marketplace: member.marketplace, name: member.name });
        if (!preview) throw new PluginManagerError(`Plugin not found in the marketplace copy on this Mac: ${memberId}`);
        return entryFromPreview({
          id: memberId,
          marketplace: member.marketplace,
          marketplaceSource: sources.get(member.marketplace),
          preview,
          installed: Boolean(memberLoaded),
          enabled: memberLoaded?.enabled ?? false,
        });
      });
      const enableAfterInstall = plugins.every((entry) => entry.componentsKnown);
      const dependencies = plugins.length > 1 ? ` with ${plugins.length - 1} dependenc${plugins.length === 2 ? "y" : "ies"}` : "";
      return finish({
        action: "install",
        plugin: id,
        noChange: false,
        summary: enableAfterInstall
          ? `Install ${id}${dependencies} and enable it. Everything it adds and runs is listed below.`
          : `Install ${id}${dependencies} without enabling it. ${REMOTE_NOTE}`,
        enableAfterInstall,
        plugins,
      });
    }

    if (!isInstalled) throw new PluginManagerError(`Plugin is not installed: ${id}`);
    const entry = currentEntry();
    if (input.action === "enable") {
      return finish({
        action: "enable",
        plugin: id,
        noChange: enabled,
        summary: enabled ? `${id} is already enabled.` : `Enable ${id}. Everything it adds and runs is listed below.`,
        plugins: [entry],
      });
    }
    if (input.action === "disable") {
      return finish({
        action: "disable",
        plugin: id,
        noChange: !enabled,
        summary: enabled ? `Disable ${id}. What it adds stops for tasks started afterwards.` : `${id} is already disabled.`,
        plugins: [entry],
      });
    }
    return finish({
      action: "remove",
      plugin: id,
      noChange: false,
      summary: `Remove ${id}: its files and its data folder are deleted, and what it adds stops for tasks started afterwards.`,
      plugins: [entry],
    });
  }

  return {
    async list({ workingDirectory }) {
      const overview = getOrvletPluginsOverview(context(workingDirectory));
      const loaded = listOrvletPlugins(context(workingDirectory)).plugins.filter((plugin) => isVisible(plugin.id));
      const installedIds = new Set(overview.installedPlugins.map((plugin) => plugin.id));
      return {
        installed: [
          ...overview.installedPlugins.filter((plugin) => isVisible(plugin.id)).map((plugin) => ({
            id: plugin.id,
            ...(plugin.version ? { version: plugin.version } : {}),
            enabled: plugin.enabled,
            ...(plugin.description ? { description: plugin.description.slice(0, 300) } : {}),
            components: plugin.componentTypes ?? [],
          })),
          // Bundled plugins have no install record but are installed.
          ...loaded
            .filter((plugin) => !installedIds.has(plugin.id))
            .map((plugin) => ({
              id: plugin.id,
              ...(plugin.version ? { version: plugin.version } : {}),
              enabled: plugin.enabled,
              ...(plugin.description ? { description: plugin.description.slice(0, 300) } : {}),
              components: plugin.components.map((group) => group.kind),
            })),
        ],
        marketplaces: overview.marketplaces.map((marketplace) => ({
          id: marketplace.id,
          source: describeMarketplaceSource(marketplace.source),
          fetched: marketplace.pluginCount > 0,
          pluginCount: marketplace.pluginCount,
        })),
      };
    },
    async search({ workingDirectory, query }) {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const overview = getOrvletPluginsOverview(context(workingDirectory));
      return [...overview.availablePlugins, ...overview.restorableBuiltins]
        .filter((plugin) => isVisible(plugin.id))
        .filter((plugin) => {
          const text = [
            plugin.name,
            plugin.description,
            plugin.listing?.displayName,
            plugin.listing?.category,
          ]
            .filter((value): value is string => typeof value === "string")
            .join(" ")
            .toLowerCase();
          return words.every((word) => text.includes(word));
        })
        .slice(0, MAX_SEARCH_RESULTS)
        .map((plugin) => ({
          id: plugin.id,
          ...(plugin.description ? { description: plugin.description.slice(0, 300) } : {}),
          ...(plugin.version ? { version: plugin.version } : {}),
          installed: plugin.installed,
          ...(plugin.listing?.category ? { category: plugin.listing.category } : {}),
        }));
    },
    plan,
    async apply({ workingDirectory, plan: approved, abortSignal }) {
      const current = await plan({ workingDirectory, action: approved.action, plugin: approved.plugin });
      if (current.digest !== approved.digest) {
        return { status: "failed", message: "The plugin changed since you approved it. Nothing was changed.", diagnostics: [] };
      }
      if (current.noChange) return { status: "unchanged", message: current.summary, diagnostics: [] };
      const { name, marketplace } = parsePluginId(current.plugin);
      const later = "It applies to tasks started afterwards; this task keeps the plugins it started with.";
      switch (current.action) {
        case "install": {
          const storageRoot = resolveOrvletPluginStorageRoot(context(workingDirectory));
          if (!current.contentReview) {
            const preview = await withPluginStorageLock(storageRoot, () =>
              installOrvletMarketplacePlugin({
                ...context(workingDirectory),
                marketplace,
                pluginName: name,
                reviewContent: true,
                reviewWorkspaceIdentity: workingDirectory,
                ...(abortSignal ? { abortSignal } : {}),
              }),
            );
            const diagnostics = preview.diagnostics.map((item) => `${item.severity}: ${item.message}`);
            if (!preview.contentReview) {
              return { status: "failed", message: `${current.plugin} could not be reviewed; nothing was installed.`, diagnostics };
            }
            pendingInstallReviews.set(reviewKey(workingDirectory, current.plugin), preview.contentReview);
            const reviewedPlan = await plan({ workingDirectory, action: "install", plugin: current.plugin });
            if (!preview.contentReview.complete) {
              return {
                status: "review-required",
                message: `Content review for ${current.plugin} is incomplete. Nothing was installed; resolve the reported issue and review again.`,
                diagnostics,
                plan: reviewedPlan,
              };
            }
            return {
              status: "review-required",
              message: `Review the content report for ${current.plugin}. Call PluginManager install again to request a separate approval before installation.`,
              diagnostics,
              plan: reviewedPlan,
            };
          }
          if (!current.contentReview.complete || current.contentReview.expiresAt <= Date.now()) {
            return { status: "failed", message: `The content review for ${current.plugin} is incomplete or expired. Review again; nothing was installed.`, diagnostics: [] };
          }
          const result = await withPluginStorageLock(storageRoot, () =>
            installOrvletMarketplacePlugin({
              ...context(workingDirectory),
              marketplace,
              pluginName: name,
              contentReviewId: current.contentReview?.reviewId,
              reviewWorkspaceIdentity: workingDirectory,
              ...(abortSignal ? { abortSignal } : {}),
              enableAfterInstall: current.enableAfterInstall === true,
            }),
          );
          const diagnostics = result.diagnostics.map((item) => `${item.severity}: ${item.message}`);
          pendingInstallReviews.delete(reviewKey(workingDirectory, current.plugin));
          if (result.installedPlugins.length === 0) {
            return { status: "failed", message: `${current.plugin} was not installed.`, diagnostics };
          }
          return {
            status: "success",
            message:
              current.enableAfterInstall === true
                ? `Installed and enabled ${current.plugin}. ${later}`
                : `Installed ${current.plugin} disabled. Its files were downloaded; ask to enable it to review what it runs.`,
            diagnostics,
          };
        }
        case "enable":
        case "disable": {
          const storageRoot = resolveOrvletPluginStorageRoot(context(workingDirectory));
          await withPluginStorageLock(storageRoot, () =>
            setOrvletPluginEnabled({ ...context(workingDirectory), plugin: current.plugin, enabled: current.action === "enable" }),
          );
          return {
            status: "success",
            message: `${current.action === "enable" ? "Enabled" : "Disabled"} ${current.plugin}. ${later}`,
            diagnostics: [],
          };
        }
        case "remove": {
          const removed = await uninstallOrvletMarketplacePlugin({ ...context(workingDirectory), pluginId: current.plugin });
          return removed
            ? { status: "success", message: `Removed ${current.plugin}. ${later}`, diagnostics: [] }
            : { status: "failed", message: `${current.plugin} could not be removed.`, diagnostics: [] };
        }
      }
    },
  };
}
