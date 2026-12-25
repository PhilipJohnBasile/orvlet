/**
 * File helpers of the sandboxed VS Code extension store (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Class 2"): package entries and tree hashes,
 * workspace document resolution, the verified shim file, and mode-preserving document writes.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ForeignExtensionLicense } from "@orvlet/shared/foreign-extension-contract";
import {
  FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES,
  FOREIGN_EXTENSION_MAX_PACKAGE_BYTES,
  analyzeForeignExtensionManifest,
  foreignTreeHashInput,
  type ForeignExtensionManifestAnalysis,
  lineStartOffsets,
  type ForeignSelection,
} from "@orvlet/shared/foreign-extension-sandbox";
import { FOREIGN_EXTENSION_SHIM_SOURCE } from "@orvlet/shared/foreign-extension-vscode-shim";
import { readMcpBundleArchive, readMcpBundleEntryAsync, type McpBundleArchive } from "../mcp-bundles/mcpBundleZip.js";

const MAX_LICENSE_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const LICENSE_FILE = /^licen[cs]e(\.(md|txt))?$/iu;
const stripBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `extension/` entries of a package, with the prefix removed. */
export function extensionEntries(archive: McpBundleArchive) {
  return archive.entries
    .filter((entry) => entry.kind === "file" && entry.path.startsWith("extension/"))
    .map((entry) => ({ entry, relativePath: entry.path.slice("extension/".length) }))
    .filter((item) => item.relativePath.length > 0);
}

export async function hashTree(root: string): Promise<string> {
  const files: { path: string; size: number; sha256: string }[] = [];
  const walk = async (directory: string, prefix: string) => {
    for (const name of (await readdir(directory)).sort()) {
      const full = join(directory, name);
      const info = await lstat(full);
      const path = prefix ? `${prefix}/${name}` : name;
      if (info.isSymbolicLink()) throw new Error(`The installed package contains a link (${path}); it was changed after install.`);
      if (info.isDirectory()) await walk(full, path);
      else if (info.isFile()) files.push({ path, size: info.size, sha256: sha256(await readFile(full)) });
      else throw new Error(`The installed package contains an unexpected entry (${path}).`);
    }
  };
  await walk(root, "");
  return sha256(foreignTreeHashInput(files));
}

export async function hashArchiveTree(archive: McpBundleArchive): Promise<string> {
  const files: { path: string; size: number; sha256: string }[] = [];
  for (const { entry, relativePath } of extensionEntries(archive)) {
    const data = await readMcpBundleEntryAsync(archive, entry);
    files.push({ path: relativePath, size: data.length, sha256: sha256(data) });
  }
  return sha256(foreignTreeHashInput(files));
}

/** Resolves a workspace-relative document to a real path inside the real workspace folder. */
export async function resolveDocument(workspacePath: string, relativePath: string): Promise<string> {
  if (!relativePath.trim() || isAbsolute(relativePath)) throw new Error("Give the file as a path relative to the workspace folder.");
  const root = await realpath(workspacePath);
  let target: string;
  try {
    target = await realpath(resolve(root, relativePath));
  } catch {
    throw new Error(`${relativePath} does not exist in this workspace.`);
  }
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${relativePath} is outside the workspace folder.`);
  const info = await stat(target);
  if (!info.isFile()) throw new Error(`${relativePath} is not a regular file.`);
  if (info.size > FOREIGN_EXTENSION_MAX_DOCUMENT_BYTES) throw new Error(`${relativePath} is larger than 2 MiB; it is not sent to an extension.`);
  return target;
}

export function decodeUtf8(data: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error(`${label} is not UTF-8 text.`);
  }
}

export function wholeDocumentSelection(text: string): ForeignSelection[] {
  const starts = lineStartOffsets(text);
  const lastLine = starts.length - 1;
  return [{ anchor: { line: 0, character: 0 }, active: { line: lastLine, character: text.length - starts[lastLine]! } }];
}

/** Writes the shim program next to the runs (read-only) and checks it byte for byte. */
export async function writeVerifiedShim(rootDir: string): Promise<string> {
  const digest = sha256(FOREIGN_EXTENSION_SHIM_SOURCE);
  const directory = join(rootDir, "runtime");
  const path = join(directory, `vscode-shim-${digest.slice(0, 12)}.cjs`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let current: Buffer | undefined;
  try {
    current = await readFile(path);
  } catch {
    current = undefined;
  }
  if (!current || sha256(current) !== digest) {
    await rm(path, { force: true });
    await writeFile(path, FOREIGN_EXTENSION_SHIM_SOURCE, { mode: 0o444, flag: "wx" });
    if (sha256(await readFile(path)) !== digest) throw new Error("The sandbox shim could not be written intact.");
  }
  return path;
}

/** Replaces a document atomically, keeping its file mode. */
export async function writeDocumentPreservingMode(documentPath: string, text: string): Promise<void> {
  const info = await stat(documentPath);
  const temporary = `${documentPath}.orvlet-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx", mode: info.mode & 0o777 });
    await chmod(temporary, info.mode & 0o777);
    await rename(temporary, documentPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Parses a package in memory: its manifest analysis and its declared and file license, verbatim. */
export async function readPackageForReview(
  bytes: Buffer,
  registryLicense: string | undefined,
): Promise<{ archive: McpBundleArchive; analysis: ForeignExtensionManifestAnalysis; license: ForeignExtensionLicense }> {
  if (bytes.length > FOREIGN_EXTENSION_MAX_PACKAGE_BYTES) throw new Error("The package is larger than 20 MiB.");
  let archive: McpBundleArchive;
  try {
    archive = readMcpBundleArchive(bytes);
  } catch (error) {
    throw new Error(`The package could not be read: ${errorText(error)}`);
  }
  const manifestEntry = archive.entries.find((entry) => entry.kind === "file" && entry.path === "extension/package.json");
  if (!manifestEntry || manifestEntry.uncompressedSize > MAX_MANIFEST_BYTES) throw new Error("The package has no readable extension/package.json.");
  let manifest: unknown;
  try {
    manifest = JSON.parse(stripBom((await readMcpBundleEntryAsync(archive, manifestEntry)).toString("utf8")));
  } catch {
    throw new Error("The package's extension/package.json is not valid JSON.");
  }
  const analysis = analyzeForeignExtensionManifest(manifest);
  const license: ForeignExtensionLicense = {};
  const declared = registryLicense ?? analysis.license;
  if (declared) license.declared = declared;
  const licenseEntry = extensionEntries(archive).find((item) => !item.relativePath.includes("/") && LICENSE_FILE.test(item.relativePath));
  if (licenseEntry && licenseEntry.entry.uncompressedSize <= MAX_LICENSE_BYTES) {
    license.fileName = licenseEntry.relativePath;
    license.text = stripBom((await readMcpBundleEntryAsync(archive, licenseEntry.entry)).toString("utf8"));
  }
  return { archive, analysis, license };
}
