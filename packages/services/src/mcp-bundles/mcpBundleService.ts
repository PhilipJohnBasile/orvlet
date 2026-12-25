// Local Host implementation of IMcpBundleService (specs/mcp-bundles.md).
import { assertMcpServerInstallAllowed } from "@orvlet/shared/node";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  buildMcpBundleServerLaunch,
  buildMcpBundleUserConfigFields,
  evaluateMcpBundleCompatibility,
  hasMcpBundleSignerChanged,
  MCP_BUNDLE_RESERVED_SERVER_NAMES,
  mcpBundleCredentialKey,
  parseMcpBundleManifest,
  requiredMcpBundleRuntime,
  toMcpBundleId,
  validateMcpBundleUserConfig,
  type McpBundleCompatibility,
  type McpBundleInspection,
  type McpBundleManifest,
  type McpBundlePathVariables,
  type McpBundleSource,
  type McpBundleUserConfigField,
  type McpBundleUserConfigValue,
  type McpServerConfig,
} from "@orvlet/shared";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IMcpSyncService } from "../mcp-sync/mcpSync.js";
import { getOrvletDataRootDir } from "../paths.js";
import type { IMcpBundleService } from "./mcpBundle.js";
import { downloadMcpBundle } from "./mcpBundleDownload.js";
import {
  absolutizeBundlePath,
  defaultPathVariables,
  summarizeManifest,
  toInstalledSummary,
  versionDirectoryName,
  type McpBundleRecord,
  type McpBundleRegistryFile,
} from "./mcpBundleRecords.js";
import { saveMcpBundleSecrets } from "./mcpBundleSecrets.js";
import { probeMcpBundleRuntimes, resolveBuiltInNodeRuntime, type McpBundleBuiltInNode } from "./mcpBundleRuntimes.js";
import { verifyMcpBundleSignature } from "./mcpBundleSignature.js";
import {
  extractMcpBundleArchive,
  MCP_BUNDLE_MAX_ARCHIVE_BYTES,
  readMcpBundleArchive,
  readMcpBundleManifestJson,
  type McpBundleArchive,
} from "./mcpBundleZip.js";

const INSPECTION_TTL_MS = 30 * 60_000;
const MAX_STAGED_INSPECTIONS = 3;
const REGISTRY_VERSION = 1;

interface StagedInspection {
  inspection: McpBundleInspection;
  archive: McpBundleArchive;
  manifest: McpBundleManifest;
  builtInNode?: McpBundleBuiltInNode;
}

export interface McpBundleServiceOptions {
  credentials: Pick<ICredentialService, "load" | "save" | "delete">;
  mcpSync: Pick<IMcpSyncService, "loadMcpFromUserDirectory" | "saveMcpToUserDirectory">;
  fetch?: typeof fetch;
  /** Defaults to `{dataRoot}/mcp-bundles`. */
  rootDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathVariables?: McpBundlePathVariables;
  /** Override for tests; `null` means no built-in Node. */
  builtInNode?: McpBundleBuiltInNode | null;
  now?: () => Date;
}

export type McpBundleServiceImpl = IMcpBundleService & {
  /** Installed bundle records (secrets excluded), for secret-reference scoping. */
  readRecords(): Promise<McpBundleRecord[]>;
};

export function createMcpBundleService(options: McpBundleServiceOptions): McpBundleServiceImpl {
  const logger = createServiceLogger("mcp-bundles");
  const rootDir = options.rootDir ?? join(getOrvletDataRootDir(), "mcp-bundles");
  const registryPath = join(rootDir, "installed.json");
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => new Date());
  const staged = new Map<string, StagedInspection>();

  const pathVariables = () => options.pathVariables ?? defaultPathVariables();

  async function readRegistry(): Promise<McpBundleRegistryFile> {
    try {
      const parsed = JSON.parse(await readFile(registryPath, "utf8")) as McpBundleRegistryFile;
      if (parsed && typeof parsed === "object" && parsed.bundles && typeof parsed.bundles === "object") {
        return { version: REGISTRY_VERSION, bundles: parsed.bundles };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(undefined, "Installed MCP bundle list could not be read", String(error));
      }
    }
    return { version: REGISTRY_VERSION, bundles: {} };
  }

  async function writeRegistry(registry: McpBundleRegistryFile): Promise<void> {
    await atomicWritePrivateTextFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
  }

  function pruneStaged(): void {
    const time = now().getTime();
    for (const [id, entry] of staged) {
      if (new Date(entry.inspection.expiresAt).getTime() <= time) staged.delete(id);
    }
    while (staged.size >= MAX_STAGED_INSPECTIONS) {
      const oldest = staged.keys().next().value;
      if (oldest === undefined) break;
      staged.delete(oldest);
    }
  }

  async function userServers() {
    const loaded = await options.mcpSync.loadMcpFromUserDirectory();
    return loaded.servers.filter((server) => server.scope === "user");
  }

  async function inspectMcpBundle(request: { filePath?: string; url?: string }): Promise<McpBundleInspection> {
    let bytes: Buffer;
    let source: McpBundleSource;
    if (request.url && !request.filePath) {
      if (!options.fetch) throw new Error("Downloading bundles is not available on this host.");
      bytes = await downloadMcpBundle(options.fetch, request.url);
      source = { kind: "url", url: request.url };
    } else if (request.filePath && !request.url) {
      const info = await stat(request.filePath);
      if (!info.isFile()) throw new Error("Choose a .mcpb or .dxt file.");
      if (info.size > MCP_BUNDLE_MAX_ARCHIVE_BYTES) throw new Error("The bundle is larger than 200 MiB.");
      bytes = await readFile(request.filePath);
      source = { kind: "file", fileName: basename(request.filePath) };
    } else {
      throw new Error("Provide either a file or an https URL.");
    }

    const archive = readMcpBundleArchive(bytes);
    const parsed = parseMcpBundleManifest(readMcpBundleManifestJson(archive));
    if (!parsed.ok) throw new Error(`The bundle manifest is not valid:\n${parsed.errors.join("\n")}`);
    const { manifest } = parsed;
    const warnings = [...parsed.warnings];
    const signature = verifyMcpBundleSignature(archive, now());
    const builtInNode = options.builtInNode === undefined ? resolveBuiltInNodeRuntime() : (options.builtInNode ?? undefined);
    const candidates = await probeMcpBundleRuntimes(requiredMcpBundleRuntime(manifest), {
      env: options.env ?? process.env,
      builtInNode: builtInNode ?? null,
    });
    const compatibility: McpBundleCompatibility = evaluateMcpBundleCompatibility({ manifest, platform, candidates });
    const bundleId = toMcpBundleId(manifest.name);
    const blockers = [...compatibility.problems];
    if (signature.status === "invalid") {
      blockers.push(`The signature is invalid: ${signature.reason ?? "it does not verify"}. The bundle may have been modified.`);
    }
    if (!archive.entries.some((entry) => entry.kind === "file" && entry.path === manifest.server.entry_point.replace(/^\.\//u, ""))) {
      if (manifest.server.type === "binary") blockers.push(`The entry point ${manifest.server.entry_point} is missing from the bundle.`);
      else warnings.push(`The entry point ${manifest.server.entry_point} is not in the bundle.`);
    }
    if (MCP_BUNDLE_RESERVED_SERVER_NAMES.has(bundleId)) {
      blockers.push(`"${bundleId}" is reserved for a built-in server.`);
    }
    // Installs obey the extension allowlist (specs/extension-allowlist.md); the final entry is checked
    // again, with its resolved command, when it is written.
    await assertMcpServerInstallAllowed(bundleId, {
      command: manifest.server.mcp_config?.command,
      args: manifest.server.mcp_config?.args,
    }).catch((error: unknown) => blockers.push(error instanceof Error ? error.message : String(error)));
    const registry = await readRegistry();
    const record = registry.bundles[bundleId];
    if (!record && (await userServers()).some((server) => server.name === bundleId)) {
      blockers.push(`An MCP server named "${bundleId}" already exists. Remove or rename it first.`);
    }
    pruneStaged();
    const inspectionId = randomUUID();
    const fields: McpBundleUserConfigField[] = buildMcpBundleUserConfigFields(manifest, pathVariables());
    const inspection: McpBundleInspection = {
      inspectionId,
      bundleId,
      serverName: bundleId,
      manifest: summarizeManifest(manifest, parsed.manifestVersion),
      signature,
      compatibility,
      userConfig: fields,
      archive: {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length,
        fileCount: archive.entries.filter((entry) => entry.kind === "file").length,
        unpackedBytes: archive.unpackedBytes,
      },
      source,
      ...(record
        ? {
            existing: hasMcpBundleSignerChanged(record.signature, signature)
              ? {
                  version: record.manifest.version,
                  values: record.values,
                  secretKeys: [],
                  signerChanged: { previous: record.signature },
                }
              : { version: record.manifest.version, values: record.values, secretKeys: record.secretKeys },
          }
        : {}),
      warnings,
      installable: blockers.length === 0,
      blockers,
      expiresAt: new Date(now().getTime() + INSPECTION_TTL_MS).toISOString(),
    };
    staged.set(inspectionId, { inspection, archive, manifest, ...(builtInNode ? { builtInNode } : {}) });
    return inspection;
  }

  async function installMcpBundle(request: {
    inspectionId: string;
    values: Record<string, McpBundleUserConfigValue>;
    secrets: Record<string, string>;
  }) {
    pruneStaged();
    const entry = staged.get(request.inspectionId);
    if (!entry) throw new Error("This review has expired. Open the bundle again.");
    const { inspection, archive, manifest } = entry;
    if (!inspection.installable) throw new Error(inspection.blockers.join(" "));

    return withFileLock(registryPath, async () => {
      const registry = await readRegistry();
      const previous = registry.bundles[inspection.bundleId];
      const servers = await userServers();
      const existingServer = servers.find((server) => server.name === inspection.serverName);
      if (existingServer && !previous) {
        throw new Error(`An MCP server named "${inspection.serverName}" already exists. Remove or rename it first.`);
      }
      // A different signer never inherits the stored secrets: they must be entered again.
      const signerChanged = previous ? hasMcpBundleSignerChanged(previous.signature, inspection.signature) : false;
      const keptSecretKeys = previous && !signerChanged ? previous.secretKeys : [];
      const validation = validateMcpBundleUserConfig({
        fields: inspection.userConfig,
        values: request.values,
        secrets: request.secrets,
        storedSecretKeys: keptSecretKeys,
      });
      const errors = Object.entries(validation.errors);
      if (errors.length > 0) throw new Error(errors.map(([key, message]) => `${key}: ${message}`).join("\n"));

      const installDir = join(rootDir, inspection.bundleId, `${versionDirectoryName(manifest.version)}-${inspection.archive.sha256.slice(0, 12)}`);
      if (previous && previous.installDir === installDir) {
        // Same archive reinstalled: reuse the files that are already there.
      } else {
        const partialDir = `${installDir}.partial-${randomUUID().slice(0, 8)}`;
        try {
          await rm(installDir, { recursive: true, force: true });
          await extractMcpBundleArchive(archive, partialDir);
          await rename(partialDir, installDir);
        } catch (error) {
          await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      }

      const secretResult = await saveMcpBundleSecrets(options.credentials, inspection.bundleId, request.secrets, logger).catch(async (error: unknown) => {
        if (previous?.installDir !== installDir) await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      });
      const secretKeys = [...new Set([...keptSecretKeys, ...secretResult.saved])].filter(
        (key) => !secretResult.cleared.includes(key) && inspection.userConfig.some((field) => field.key === key && field.sensitive),
      );
      const selected = inspection.compatibility.runtime.selected;
      const runtime = selected
        ? {
            kind: selected.kind,
            command: selected.command,
            ...(selected.source === "built-in" && entry.builtInNode ? { env: entry.builtInNode.env } : {}),
          }
        : undefined;
      const launch = buildMcpBundleServerLaunch({
        manifest,
        bundleId: inspection.bundleId,
        installDir,
        platform,
        variables: pathVariables(),
        values: validation.values,
        secretKeys,
        ...(runtime ? { runtime } : {}),
      });
      const args = await Promise.all(launch.args.map((arg) => absolutizeBundlePath(arg, installDir)));
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(launch.env)) env[key] = await absolutizeBundlePath(value, installDir);
      const config: McpServerConfig = {
        type: "stdio",
        command: launch.command,
        args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(existingServer?.enabled === false ? { enabled: false } : {}),
      };
      const timestamp = now().toISOString();
      const record: McpBundleRecord = {
        bundleId: inspection.bundleId,
        serverName: inspection.serverName,
        manifest: inspection.manifest,
        signature: inspection.signature,
        source: inspection.source,
        sha256: inspection.archive.sha256,
        installDir,
        installedAt: previous?.installedAt ?? timestamp,
        updatedAt: timestamp,
        values: validation.values,
        secretKeys,
        ...(selected
          ? {
              runtime: {
                kind: selected.kind,
                source: selected.source,
                command: selected.command,
                ...(selected.version ? { version: selected.version } : {}),
              },
            }
          : {}),
        launch: { command: launch.command, args, env },
      };
      try {
        await options.mcpSync.saveMcpToUserDirectory({
          action: "upsert",
          source: "orvletagentmcp",
          name: inspection.serverName,
          config,
        });
        registry.bundles[inspection.bundleId] = record;
        await writeRegistry(registry);
      } catch (error) {
        await secretResult.rollback();
        await options.mcpSync
          .saveMcpToUserDirectory(
            previous && existingServer
              ? { action: "upsert", source: "orvletagentmcp", name: previous.serverName, config: existingServer.config }
              : { action: "delete", source: "orvletagentmcp", name: inspection.serverName },
          )
          .catch(() => undefined);
        if (previous?.installDir !== installDir) await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      if (previous && signerChanged) {
        for (const key of previous.secretKeys.filter((stored) => !secretKeys.includes(stored))) {
          await options.credentials.delete(mcpBundleCredentialKey(previous.bundleId, key)).catch((error: unknown) =>
            logger.warn(undefined, "An MCP bundle secret could not be removed", key, String(error)),
          );
        }
      }
      if (previous && previous.installDir !== installDir) {
        await rm(previous.installDir, { recursive: true, force: true }).catch((error: unknown) =>
          logger.warn(undefined, "The previous bundle version could not be removed", previous.installDir, String(error)),
        );
      }
      staged.delete(request.inspectionId);
      logger.info(undefined, "MCP bundle installed", {
        bundleId: record.bundleId,
        version: record.manifest.version,
        signature: record.signature.status,
        updatedFrom: previous?.manifest.version,
      });
      return {
        bundle: toInstalledSummary(record, true),
        ...(previous && previous.manifest.version !== record.manifest.version ? { updatedFrom: previous.manifest.version } : {}),
      };
    });
  }

  async function listMcpBundles() {
    const registry = await readRegistry();
    const names = new Set((await userServers()).map((server) => server.name));
    return {
      bundles: Object.values(registry.bundles)
        .sort((left, right) => left.bundleId.localeCompare(right.bundleId))
        .map((record) => toInstalledSummary(record, names.has(record.serverName))),
    };
  }

  async function uninstallMcpBundle(request: { bundleId: string }): Promise<void> {
    await withFileLock(registryPath, async () => {
      const registry = await readRegistry();
      const record = registry.bundles[request.bundleId];
      if (!record) throw new Error(`No installed bundle named "${request.bundleId}".`);
      if ((await userServers()).some((server) => server.name === record.serverName)) {
        await options.mcpSync.saveMcpToUserDirectory({ action: "delete", source: "orvletagentmcp", name: record.serverName });
      }
      for (const key of record.secretKeys) {
        await options.credentials.delete(mcpBundleCredentialKey(record.bundleId, key)).catch((error: unknown) =>
          logger.warn(undefined, "An MCP bundle secret could not be removed", key, String(error)),
        );
      }
      delete registry.bundles[request.bundleId];
      await writeRegistry(registry);
      // Only Orvlet's own copy under mcp-bundles/<id> is removed.
      const bundleRoot = join(rootDir, record.bundleId);
      if (record.installDir.startsWith(`${bundleRoot}${sep}`)) {
        await rm(bundleRoot, { recursive: true, force: true });
      }
      logger.info(undefined, "MCP bundle uninstalled", { bundleId: record.bundleId });
    });
  }

  return {
    inspectMcpBundle,
    installMcpBundle,
    listMcpBundles,
    uninstallMcpBundle,
    async readRecords() {
      return Object.values((await readRegistry()).bundles);
    },
  };
}
