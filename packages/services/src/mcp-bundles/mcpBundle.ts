import type {
  McpBundleInspectRequest,
  McpBundleInspection,
  McpBundleInstallRequest,
  McpBundleInstallResult,
  McpBundleListResult,
} from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * MCP Bundle (.mcpb / .dxt) installation on the Local Host (specs/mcp-bundles.md). Installed
 * bundles become user MCP servers; enabling and disabling uses the normal MCP settings.
 */
export interface IMcpBundleService {
  /** Reads a local file or downloads an https URL and stages it for review. Installs nothing. */
  inspectMcpBundle(request: McpBundleInspectRequest): Promise<McpBundleInspection>;
  /** Installs (or updates) exactly the staged archive that was reviewed. */
  installMcpBundle(request: McpBundleInstallRequest): Promise<McpBundleInstallResult>;
  listMcpBundles(): Promise<McpBundleListResult>;
  /** Removes the server entry, the bundle's secrets, its files and its record. */
  uninstallMcpBundle(request: { bundleId: string }): Promise<void>;
}

export const IMcpBundleService = createServiceDescriptor<IMcpBundleService>(ServiceChannels.McpBundles);
