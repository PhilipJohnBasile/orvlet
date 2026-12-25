// Presentation of Settings → Extensions (specs/extensions.md).
import type { OrvletExtensionInfo, OrvletExtensionStatus } from "@orvlet/shared";

export const EXTENSION_STATUS_LABELS: Record<OrvletExtensionStatus, string> = {
  loaded: "Loaded",
  off: "Off",
  failed: "Failed",
  "needs-folder-trust": "Needs folder trust",
  "needs-enabling": "Needs enabling",
  changed: "Changed since you enabled it",
  blocked: "Blocked by the extension allowlist",
};

export const EXTENSION_SOURCE_LABELS: Record<OrvletExtensionInfo["source"], string> = {
  user: "User",
  project: "Project",
  plugin: "Plugin",
};

export const EXTENSION_RATING_LABELS: Record<OrvletExtensionInfo["tools"][number]["rating"], string> = {
  read: "reads",
  write: "writes",
  exec: "runs commands",
};

/** One line summarizing what an extension registered. */
export function describeExtensionRegistrations(extension: OrvletExtensionInfo): string {
  const parts: string[] = [];
  if (extension.tools.length > 0) {
    parts.push(
      `Tools: ${extension.tools.map((tool) => `${tool.name} (${EXTENSION_RATING_LABELS[tool.rating]})`).join(", ")}`,
    );
  }
  if (extension.commands.length > 0) {
    parts.push(`Commands: ${extension.commands.map((command) => `/${command.name}`).join(", ")}`);
  }
  if (extension.events.length > 0) parts.push(`Events: ${extension.events.join(", ")}`);
  if (extension.contextProviders.length > 0) {
    parts.push(`Context: ${extension.contextProviders.join(", ")}`);
  }
  const modelProviders = extension.modelProviders ?? [];
  if (modelProviders.length > 0) {
    parts.push(`Model providers: ${modelProviders.map((provider) => provider.title).join(", ")}`);
  }
  const routes = describeExtensionRoutes(extension);
  if (routes) parts.push(routes);
  return parts.length > 0 ? parts.join(" · ") : "Registers nothing.";
}

/**
 * The HTTP routes a plugin extension serves (specs/plugin-surfaces.md, "HTTP routes"), or null.
 * Never the address or the token: programs read those from the discovery file.
 */
export function describeExtensionRoutes(extension: OrvletExtensionInfo): string | null {
  const routes = extension.routes ?? [];
  if (routes.length === 0) return null;
  return `HTTP routes on 127.0.0.1 (token required): ${routes.map((route) => `${route.method} ${route.path}`).join(", ")}`;
}

type ExtensionModelProviderInfo = NonNullable<OrvletExtensionInfo["modelProviders"]>[number];

/** What a model provider receives, shown next to its Allow switch (specs/extensions-model-providers.md). */
export const EXTENSION_MODEL_PROVIDER_CONSENT =
  "Answers the turns of tasks you switch to its models. It receives everything those tasks send to a model: the conversation, tool results and file contents. The privacy filter does not apply.";

/** The state line of a model provider in Settings → Extensions. */
export function describeExtensionModelProviderState(provider: ExtensionModelProviderInfo): string {
  if (provider.allowed) return "Allowed. New tasks offer its models in the model picker.";
  if (provider.changed) return "Changed since you allowed it.";
  return "Off.";
}

/** The models of a provider, one line. */
export function describeExtensionModels(provider: ExtensionModelProviderInfo): string {
  return `Models: ${provider.models.map((model) => model.title).join(", ")}`;
}

/** Why the Enabled switch cannot be used, if it cannot. */
export function extensionEnableBlockedReason(extension: OrvletExtensionInfo, folderTrusted: boolean): string | null {
  if (extension.source === "project" && !folderTrusted) {
    return "Trust this folder (Settings → Hooks) before enabling project extensions.";
  }
  return null;
}

/** The value the Enabled switch shows. A changed project extension shows as off until re-enabled. */
export function extensionSwitchChecked(extension: OrvletExtensionInfo): boolean {
  if (extension.status === "changed" || extension.status === "needs-folder-trust") return false;
  return extension.enabled;
}
