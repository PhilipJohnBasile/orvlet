/**
 * Installed VS Code extensions that run in Orvlet's OS sandbox (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Class 2"). The Local Host owns the packages, the
 * install records, enablement pinned to the package tree hash, reviewed-package staging and every
 * run. Every step is an explicit user operation; nothing installs, enables, runs or writes by
 * itself, and nothing here retries or refreshes in the background.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES,
  FOREIGN_EXTENSION_MAX_PACKAGE_BYTES,
  FOREIGN_EXTENSION_STAGING_TTL_MS,
  applyForeignEditBatches,
  assertSandboxedForeignExecutionAvailable,
  foreignLanguageIdFor,
} from "@orvlet/shared/foreign-extension-sandbox";
import {
  foreignExtensionConsentText,
  type ForeignExtensionLicense,
  type ForeignExtensionList,
  type ForeignExtensionOperations,
  type ForeignExtensionReview,
  type ForeignExtensionRunRequest,
  type ForeignExtensionRunResult,
  type ForeignExtensionSource,
  type ForeignExtensionView,
} from "@orvlet/shared/foreign-extension-contract";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { buildOpenVsxExtensionSearchUrl, parseOpenVsxThemeSearchResponse, type OpenVsxThemeSearchResult } from "@orvlet/shared/open-vsx";
import { readMcpBundleEntryAsync, type McpBundleArchive } from "../mcp-bundles/mcpBundleZip.js";
import { getOpenVsxJson } from "../open-vsx/openVsxThemes.js";
import {
  decodeUtf8,
  errorText,
  extensionEntries,
  hashArchiveTree,
  hashTree,
  readPackageForReview,
  resolveDocument,
  sha256,
  wholeDocumentSelection,
  writeDocumentPreservingMode,
  writeVerifiedShim,
} from "./foreignExtensionFiles.js";
import { fetchReviewedOpenVsxPackage } from "./foreignExtensionOpenVsx.js";
import {
  resolveForeignSandboxRuntime,
  runInForeignExtensionSandbox,
  sandboxExecExists,
  type ForeignSandboxRuntime,
} from "./foreignExtensionSandbox.js";

const MAX_STAGED = 4;

export interface ForeignExtensionsDependencies {
  /** `<Orvlet data root>/foreign-extensions/v1`. */
  rootDir: () => string;
  fetch?: typeof fetch;
  isOffline?: () => Promise<boolean>;
  isFolderTrusted: (target: { workspacePath: string; workspaceIdentity?: string }) => Promise<boolean>;
  runtime?: () => Promise<ForeignSandboxRuntime>;
  platform?: string;
  sandboxExecExists?: () => Promise<boolean>;
  now?: () => number;
  /** Test seam: false drops Node's permission flags so only Seatbelt stands. */
  nodePermissionLayer?: boolean;
}

interface InstalledRecord {
  id: string;
  version: string;
  displayName?: string;
  description?: string;
  source: ForeignExtensionSource;
  packageSha256: string;
  treeSha256: string;
  license: ForeignExtensionLicense;
  consentText: string;
  licenseAcceptedAt: number;
  installedAt: number;
  enabledTreeSha256?: string;
  main: string;
  commands: ForeignExtensionView["commands"];
  notUsed: string[];
  configurationDefaults: Record<string, unknown>;
  enginesVscode?: string;
  packageFolder: string;
}

interface InstalledFile {
  version: 1;
  extensions: InstalledRecord[];
}

interface Staged {
  review: ForeignExtensionReview;
  bytes: Buffer;
  archive: McpBundleArchive;
  expiresAt: number;
}

function viewOf(record: InstalledRecord, root: string): ForeignExtensionView {
  return {
    id: record.id,
    version: record.version,
    ...(record.displayName ? { displayName: record.displayName } : {}),
    ...(record.description ? { description: record.description } : {}),
    source: record.source,
    packageSha256: record.packageSha256,
    treeSha256: record.treeSha256,
    license: record.license,
    licenseAcceptedAt: record.licenseAcceptedAt,
    installedAt: record.installedAt,
    enabled: record.enabledTreeSha256 === record.treeSha256,
    commands: record.commands,
    notUsed: record.notUsed,
    ...(record.enginesVscode ? { enginesVscode: record.enginesVscode } : {}),
    packageDir: join(root, "packages", record.packageFolder),
    storageDir: join(root, "storage", record.id),
  };
}

export function createForeignExtensionOperations(dependencies: ForeignExtensionsDependencies): ForeignExtensionOperations {
  const now = dependencies.now ?? Date.now;
  const staged = new Map<string, Staged>();
  const indexPath = () => join(dependencies.rootDir(), "installed.json");

  const readIndex = async (): Promise<InstalledFile> => {
    try {
      const parsed = JSON.parse(await readFile(indexPath(), "utf8")) as InstalledFile;
      if (parsed?.version !== 1 || !Array.isArray(parsed.extensions)) throw new Error("unexpected shape");
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, extensions: [] };
      throw new Error(`The installed VS Code extensions list could not be read: ${errorText(error)}`);
    }
  };
  const updateIndex = async <T>(change: (file: InstalledFile) => Promise<T> | T): Promise<T> => {
    await mkdir(dependencies.rootDir(), { recursive: true, mode: 0o700 });
    return withFileLock(indexPath(), async () => {
      const file = await readIndex();
      const result = await change(file);
      await atomicWritePrivateTextFile(indexPath(), `${JSON.stringify(file, null, 2)}\n`);
      return result;
    });
  };
  const findRecord = async (id: string) => {
    const record = (await readIndex()).extensions.find((entry) => entry.id === id);
    if (!record) throw new Error(`${id} is not installed.`);
    return record;
  };
  const availability = async (): Promise<string | undefined> => {
    try {
      assertSandboxedForeignExecutionAvailable(dependencies.platform ?? process.platform, await (dependencies.sandboxExecExists ?? sandboxExecExists)());
      return undefined;
    } catch (error) {
      return errorText(error);
    }
  };
  const refuseWhenOffline = async () => {
    if (await dependencies.isOffline?.()) throw new Error("Open VSX is not contacted while offline mode is on.");
  };
  const requireFetch = () => {
    if (!dependencies.fetch) throw new Error("Open VSX is not available on this host.");
    return dependencies.fetch;
  };

  const stage = async (
    bytes: Buffer,
    source: ForeignExtensionSource,
    registry: ForeignExtensionReview["registry"] | undefined,
    registrySha256Verified: boolean,
  ): Promise<ForeignExtensionReview> => {
    const { archive, analysis, license } = await readPackageForReview(bytes, registry?.license);
    const id = analysis.id ?? "unknown.unknown";
    const version = analysis.version ?? "0.0.0";
    const installed = (await readIndex()).extensions.find((entry) => entry.id === id);
    const review: ForeignExtensionReview = {
      stagingId: randomUUID(),
      source,
      packageSha256: sha256(bytes),
      registrySha256Verified,
      ...(registry ? { registry } : {}),
      analysis,
      license,
      consentText: foreignExtensionConsentText({ id, version, license }),
      fileCount: extensionEntries(archive).length,
      unpackedBytes: archive.unpackedBytes,
      ...(installed ? { installedVersion: installed.version } : {}),
    };
    for (const [key, value] of staged) if (value.expiresAt <= now()) staged.delete(key);
    while (staged.size >= MAX_STAGED) staged.delete(staged.keys().next().value!);
    staged.set(review.stagingId, { review, bytes, archive, expiresAt: now() + FOREIGN_EXTENSION_STAGING_TTL_MS });
    return review;
  };

  const ensureShim = () => writeVerifiedShim(dependencies.rootDir());

  const assertTrusted = async (workspacePath: string, workspaceIdentity?: string) => {
    const identity = workspaceIdentity?.trim();
    const trusted = await dependencies.isFolderTrusted({ workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) });
    if (!trusted) throw new Error("Trust this folder first (Settings → Privacy & network → Folder trust); sandboxed extensions run only on files in trusted folders.");
  };

  return {
    async listForeignExtensions(): Promise<ForeignExtensionList> {
      const root = dependencies.rootDir();
      const unavailableReason = await availability();
      return {
        extensions: (await readIndex()).extensions.map((record) => viewOf(record, root)),
        ...(unavailableReason ? { unavailableReason } : {}),
      };
    },

    async searchOpenVsxExtensions(request): Promise<OpenVsxThemeSearchResult> {
      await refuseWhenOffline();
      const body = await getOpenVsxJson(requireFetch(), buildOpenVsxExtensionSearchUrl(request), "search");
      try {
        return parseOpenVsxThemeSearchResponse(body);
      } catch {
        throw new Error("Open VSX search returned an unexpected response");
      }
    },

    async reviewOpenVsxExtension(request): Promise<ForeignExtensionReview> {
      await refuseWhenOffline();
      const fetched = await fetchReviewedOpenVsxPackage(requireFetch(), request);
      return stage(fetched.bytes, fetched.source, fetched.registry, fetched.registrySha256Verified);
    },

    async reviewForeignExtensionFile(request): Promise<ForeignExtensionReview> {
      if (!isAbsolute(request.path) || !request.path.toLowerCase().endsWith(".vsix")) throw new Error("Choose a .vsix file.");
      const info = await stat(request.path);
      if (!info.isFile()) throw new Error("Choose a .vsix file.");
      if (info.size > FOREIGN_EXTENSION_MAX_PACKAGE_BYTES) throw new Error("The package is larger than 20 MiB.");
      return stage(await readFile(request.path), { kind: "file", fileName: basename(request.path) }, undefined, false);
    },

    async installForeignExtension(request): Promise<ForeignExtensionView> {
      const entry = staged.get(request.stagingId);
      if (!entry || entry.expiresAt <= now()) {
        staged.delete(request.stagingId);
        throw new Error("This review expired or is unknown; review the package again before installing.");
      }
      const { review, archive } = entry;
      if (request.acceptedConsentText !== review.consentText) throw new Error("Accept the license shown for this exact package before installing.");
      if (!review.analysis.supported || !review.analysis.id || !review.analysis.main)
        throw new Error(`This package cannot run in the sandbox: ${review.analysis.reasons.join(" ")}`);
      const id = review.analysis.id;
      const version = review.analysis.version ?? "0.0.0";
      const root = dependencies.rootDir();
      const packageFolder = `${id}@${version}-${review.packageSha256.slice(0, 12)}`;
      const packagesDir = join(root, "packages");
      await mkdir(packagesDir, { recursive: true, mode: 0o700 });
      const temporary = join(packagesDir, `.install-${randomUUID()}`);
      try {
        for (const { entry: zipEntry, relativePath } of extensionEntries(archive)) {
          const target = resolve(temporary, ...relativePath.split("/"));
          const rel = relative(temporary, target);
          if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Unsafe entry path: ${relativePath}`);
          await mkdir(resolve(target, ".."), { recursive: true, mode: 0o755 });
          await writeFile(target, await readMcpBundleEntryAsync(archive, zipEntry), { flag: "wx", mode: 0o444 });
        }
        const treeSha256 = await hashTree(temporary);
        if (treeSha256 !== (await hashArchiveTree(archive))) throw new Error("The extracted package differs from the reviewed one.");
        const view = await updateIndex(async (file) => {
          const previous = file.extensions.find((record) => record.id === id);
          const finalDir = join(packagesDir, packageFolder);
          if (previous && previous.packageFolder !== packageFolder) await rm(join(packagesDir, previous.packageFolder), { recursive: true, force: true });
          await rm(finalDir, { recursive: true, force: true });
          await rename(temporary, finalDir);
          const record: InstalledRecord = {
            id,
            version,
            ...(review.analysis.displayName ? { displayName: review.analysis.displayName } : {}),
            ...(review.analysis.description ? { description: review.analysis.description } : {}),
            source: review.source,
            packageSha256: review.packageSha256,
            treeSha256,
            license: review.license,
            consentText: review.consentText,
            licenseAcceptedAt: now(),
            installedAt: now(),
            main: review.analysis.main!,
            commands: review.analysis.commands,
            notUsed: review.analysis.notUsed,
            configurationDefaults: review.analysis.configurationDefaults,
            ...(review.analysis.enginesVscode ? { enginesVscode: review.analysis.enginesVscode } : {}),
            packageFolder,
          };
          file.extensions = [...file.extensions.filter((existing) => existing.id !== id), record];
          return viewOf(record, root);
        });
        staged.delete(request.stagingId);
        await mkdir(join(root, "storage", id), { recursive: true, mode: 0o700 });
        return view;
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    },

    async setForeignExtensionEnabled(request): Promise<ForeignExtensionView> {
      const root = dependencies.rootDir();
      const record = await findRecord(request.id);
      if (request.enabled) {
        if (request.treeSha256 !== record.treeSha256) throw new Error("Enable the extension with the package hash shown for it.");
        const current = await hashTree(join(root, "packages", record.packageFolder));
        if (current !== record.treeSha256) throw new Error("The installed package changed after install; remove it and install it again.");
      }
      return updateIndex((file) => {
        const target = file.extensions.find((entry) => entry.id === request.id);
        if (!target) throw new Error(`${request.id} is not installed.`);
        if (request.enabled) target.enabledTreeSha256 = target.treeSha256;
        else delete target.enabledTreeSha256;
        return viewOf(target, root);
      });
    },

    async removeForeignExtension(request): Promise<void> {
      const root = dependencies.rootDir();
      await updateIndex(async (file) => {
        const target = file.extensions.find((entry) => entry.id === request.id);
        if (!target) throw new Error(`${request.id} is not installed.`);
        await rm(join(root, "packages", target.packageFolder), { recursive: true, force: true });
        await rm(join(root, "storage", target.id), { recursive: true, force: true });
        file.extensions = file.extensions.filter((entry) => entry.id !== request.id);
      });
    },

    async runForeignExtensionCommand(request: ForeignExtensionRunRequest): Promise<ForeignExtensionRunResult> {
      const started = now();
      const root = dependencies.rootDir();
      assertSandboxedForeignExecutionAvailable(dependencies.platform ?? process.platform, await (dependencies.sandboxExecExists ?? sandboxExecExists)());
      const record = await findRecord(request.id);
      if (record.enabledTreeSha256 !== record.treeSha256) throw new Error(`${record.id} is off. Enable it first.`);
      await assertTrusted(request.workspacePath, request.workspaceIdentity);
      const documentPath = await resolveDocument(request.workspacePath, request.relativePath);
      if (!record.commands.some((command) => command.command === request.command))
        throw new Error(`${request.command} is not a command ${record.id} declares.`);
      const packageDir = join(root, "packages", record.packageFolder);
      const currentTree = await hashTree(packageDir).catch(() => "");
      if (currentTree !== record.treeSha256) {
        await updateIndex((file) => {
          const target = file.extensions.find((entry) => entry.id === record.id);
          if (target) delete target.enabledTreeSha256;
        });
        throw new Error(`${record.id} changed since you enabled it, so it was turned off and not run.`);
      }
      const originalBytes = await readFile(documentPath);
      const original = decodeUtf8(originalBytes, request.relativePath);
      const storageDir = join(root, "storage", record.id);
      await mkdir(storageDir, { recursive: true, mode: 0o700 });
      const hostScriptPath = await ensureShim();
      const runtime = await (dependencies.runtime ?? (() => resolveForeignSandboxRuntime()))();
      const selections = request.selections?.length ? request.selections : wholeDocumentSelection(original);
      const outcome = await runInForeignExtensionSandbox({
        runtime,
        hostScriptPath,
        packageDir,
        storageDir,
        extensionId: record.id,
        main: record.main,
        configuration: record.configurationDefaults,
        execute: {
          command: request.command,
          document: {
            uri: `file://${encodeURI(documentPath)}`,
            fileName: documentPath,
            languageId: foreignLanguageIdFor(documentPath),
            text: original,
          },
          selections,
        },
        ...(dependencies.nodePermissionLayer === false ? { nodePermissionLayer: false } : {}),
      });
      let error = outcome.error;
      let resultText: string | undefined;
      let editCount = 0;
      if (!error && outcome.execute) {
        editCount = outcome.execute.editBatches.reduce((total, batch) => total + batch.length, 0);
        const applied = applyForeignEditBatches(original, outcome.execute.editBatches);
        if (!applied.ok) error = `The extension's edits could not be applied: ${applied.error}`;
        else if (sha256(applied.text) !== outcome.execute.finalTextSha256)
          error = "The extension's edits do not reproduce the text it reported; no result is offered.";
        else resultText = applied.text;
        if (!outcome.execute.ok) error = outcome.execute.error ?? "The command failed.";
      }
      return {
        runId: randomUUID(),
        ok: !error && resultText !== undefined,
        ...(error ? { error } : {}),
        extensionId: record.id,
        command: request.command,
        relativePath: request.relativePath,
        originalSha256: sha256(originalBytes),
        ...(resultText !== undefined && !error ? { resultText } : {}),
        changed: resultText !== undefined && !error && resultText !== original,
        editCount,
        messages: outcome.messages,
        output: outcome.output,
        statusBar: outcome.statusBar,
        unsupported: outcome.unsupported,
        console: outcome.console,
        registeredCommands: outcome.registeredCommands,
        durationMs: now() - started,
        sandbox: { profileSha256: sha256(outcome.sandbox.profile), nodePermissionFlags: outcome.sandbox.nodeFlags, runtime: runtime.executable },
      };
    },

    async writeForeignExtensionResult(request) {
      await assertTrusted(request.workspacePath, request.workspaceIdentity);
      if (Buffer.byteLength(request.text) > FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES * 2) throw new Error("The result is too large to write.");
      const documentPath = await resolveDocument(request.workspacePath, request.relativePath);
      const current = await readFile(documentPath);
      if (sha256(current) !== request.expectedOriginalSha256)
        throw new Error(`${request.relativePath} changed since the extension ran; run the command again.`);
      await writeDocumentPreservingMode(documentPath, request.text);
      return { written: true as const, sha256: sha256(request.text) };
    },
  };
}
