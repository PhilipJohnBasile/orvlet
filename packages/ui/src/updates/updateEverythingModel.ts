// Pure aggregator for the unified Update Everything dialog (Wave 11E #23).

export type UpdateEverythingCategory = "app" | "engine" | "plugins" | "cli";
export type UpdateEverythingItemStatus =
  | "checking"
  | "up-to-date"
  | "available"
  | "updating"
  | "downloaded"
  | "updated"
  | "unavailable"
  | "error";

export interface UpdateEverythingItem {
  id: string;
  category: UpdateEverythingCategory;
  name: string;
  currentVersion: string;
  availableVersion?: string;
  status: UpdateEverythingItemStatus;
  detail?: string;
}

export interface UpdateEverythingSnapshotInput {
  appVersion: string;
  appAvailableVersion?: string | null;
  appStatus?: "checking" | "up-to-date" | "available" | "unavailable" | "error";
  appDetail?: string | null;
  engineRunning: boolean;
  engineVersion?: string | null;
  engineAvailableVersion?: string | null;
  plugins: readonly {
    id: string;
    name: string;
    version: string;
    availableVersion?: string | null;
  }[];
  pluginsChecked?: boolean;
  cliInstalled: boolean;
  cliVersion?: string | null;
  cliNeedsUpdate?: boolean;
}

export function buildUpdateEverythingItems(
  input: UpdateEverythingSnapshotInput,
): UpdateEverythingItem[] {
  const items: UpdateEverythingItem[] = [];

  const resolvedAppStatus: UpdateEverythingItemStatus =
    input.appStatus ?? (input.appAvailableVersion ? "available" : "up-to-date");
  const resolvedAppDetail =
    input.appDetail ??
    (resolvedAppStatus === "checking"
      ? "Checking the signed release feed…"
      : resolvedAppStatus === "available" && input.appAvailableVersion
        ? `Version ${input.appAvailableVersion} ready to download and verify`
        : resolvedAppStatus === "up-to-date"
          ? "Signed release matches current channel"
          : resolvedAppStatus === "unavailable"
            ? "Update checks are not available in this build"
            : "Could not verify the signed release feed");

  items.push({
    id: "orvlet-app",
    category: "app",
    name: "Orvlet desktop app",
    currentVersion: input.appVersion,
    ...(input.appAvailableVersion ? { availableVersion: input.appAvailableVersion } : {}),
    status: resolvedAppStatus,
    detail: resolvedAppDetail,
  });

  items.push({
    id: "orvlet-engine",
    category: "engine",
    name: "Orvlet Engine (local MLX runtime)",
    currentVersion: input.engineVersion ?? (input.engineRunning ? "bundled" : "not running"),
    ...(input.engineAvailableVersion ? { availableVersion: input.engineAvailableVersion } : {}),
    status: input.engineAvailableVersion
      ? "available"
      : input.engineRunning
        ? "up-to-date"
        : "unavailable",
    detail: input.engineAvailableVersion
      ? `Engine update ${input.engineAvailableVersion} available`
      : input.engineRunning
        ? "Local inference engine active and aligned with app bundle"
        : "Start Orvlet Engine in Local models to inspect runtime status",
  });

  if (input.plugins.length === 0) {
    items.push({
      id: "plugins-none",
      category: "plugins",
      name: "Installed plugins & extensions",
      currentVersion: input.pluginsChecked === false ? "not checked" : "0 installed",
      status: input.pluginsChecked === false ? "unavailable" : "up-to-date",
      detail:
        input.pluginsChecked === false
          ? "Open Plugin marketplace to inspect installed add-ons"
          : "No marketplace plugins currently installed",
    });
  } else {
    for (const plugin of input.plugins) {
      items.push({
        id: `plugin:${plugin.id}`,
        category: "plugins",
        name: plugin.name,
        currentVersion: plugin.version,
        ...(plugin.availableVersion ? { availableVersion: plugin.availableVersion } : {}),
        status: plugin.availableVersion ? "available" : "up-to-date",
      });
    }
  }

  items.push({
    id: "orvlet-cli",
    category: "cli",
    name: "Orvlet CLI (orvlet)",
    currentVersion: input.cliInstalled ? (input.cliVersion ?? input.appVersion) : "not installed",
    ...(input.cliNeedsUpdate ? { availableVersion: input.appVersion } : {}),
    status: !input.cliInstalled
      ? "unavailable"
      : input.cliNeedsUpdate
        ? "available"
        : "up-to-date",
    detail: !input.cliInstalled
      ? "Install the command-line launcher from Settings → About → Command line"
      : input.cliNeedsUpdate
        ? "CLI symlink points to an older build"
        : "Command-line launcher is current",
  });

  return items;
}

export function summarizeUpdateEverything(items: readonly UpdateEverythingItem[]): {
  pendingCount: number;
  upToDateCount: number;
  errorCount: number;
  hasUpdates: boolean;
  summaryLabel: string;
} {
  let pendingCount = 0;
  let upToDateCount = 0;
  let errorCount = 0;
  let downloadedCount = 0;
  for (const item of items) {
    if (item.status === "available") pendingCount += 1;
    else if (item.status === "downloaded") downloadedCount += 1;
    else if (item.status === "up-to-date" || item.status === "updated") upToDateCount += 1;
    else if (item.status === "error") errorCount += 1;
  }
  const appItem = items.find((item) => item.id === "orvlet-app");
  const summaryLabel =
    appItem?.status === "checking"
      ? "Checking for updates…"
      : pendingCount > 0
        ? `${pendingCount} update${pendingCount === 1 ? "" : "s"} ready`
        : downloadedCount > 0
          ? "Update downloaded and verified — ready to open or install"
          : errorCount > 0
            ? "Update check failed"
            : appItem?.status === "unavailable"
              ? "App update checks are not available in this build"
              : "Everything is up to date";
  return {
    pendingCount,
    upToDateCount,
    errorCount,
    hasUpdates: pendingCount > 0,
    summaryLabel,
  };
}
