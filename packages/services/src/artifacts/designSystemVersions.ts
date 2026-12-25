// Immutable design-system versions and applying one to an HTML artifact (specs/design-systems.md,
// "Versions" and "Applying a version").
import { lstat, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import {
  DESIGN_SYSTEM_APPLIED_FOLDER,
  DESIGN_SYSTEM_ID_PATTERN,
  DESIGN_SYSTEM_LIMITS,
  DESIGN_SYSTEM_MANIFEST,
  DESIGN_SYSTEMS_FOLDER,
  designSystemManifestSchema,
  designSystemResources,
  designSystemTokensCss,
  effectiveLicense,
  fileExtension,
  isSafeTokenValue,
  replaceDesignSystemBlock,
  type DesignSystemImportReport,
  type DesignSystemManifest,
  type DesignSystemSelection,
  type DesignSystemSummary,
  type DesignSystemVersionFile,
  type DesignSystemVersionRecord,
} from "@orvlet/shared/design-systems";
import { STATE_FILE, packageFileProblem, type DesignSystemImportState } from "./designSystemImport.js";
import {
  containedDir,
  listNames,
  readContainedFile,
  readJsonFile,
  sha256Hex,
  writeContainedAtomically,
} from "./designSystemFiles.js";

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
/** File names that are safe inside an HTML attribute and a CSS string without escaping. */
const PLAIN_PATH_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const RESERVED_PATHS = new Set(["tokens.css", "version.json"]);

async function existingSystemDir(root: string, systemId: unknown): Promise<string> {
  if (typeof systemId !== "string" || !DESIGN_SYSTEM_ID_PATTERN.test(systemId)) throw new Error("Unknown design system.");
  const path = join(root, ...DESIGN_SYSTEMS_FOLDER.split("/"), systemId);
  const info = await lstat(path).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`No design system named ${systemId} in this project.`);
  return containedDir(root, [...DESIGN_SYSTEMS_FOLDER.split("/"), systemId]);
}

async function readManifest(systemDir: string): Promise<DesignSystemManifest> {
  const data = await readContainedFile(systemDir, `package/${DESIGN_SYSTEM_MANIFEST}`);
  if (!data) throw new Error("The design system has no imported manifest.");
  return designSystemManifestSchema.parse(JSON.parse(data.toString("utf8")));
}

function versionContentKey(record: DesignSystemVersionRecord): string {
  return JSON.stringify({ tokens: record.tokens, fonts: record.fonts, files: record.files.map((file) => [file.path, file.sha256, file.license]) });
}

export async function readVersionRecord(systemDir: string, version: unknown): Promise<DesignSystemVersionRecord | null> {
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) throw new Error("Invalid version name.");
  return readJsonFile<DesignSystemVersionRecord>(systemDir, `versions/${version}/version.json`);
}

/** The next content version of a system, matching the publisher's 1.0.0, 1.1.0, … sequence. */
export async function nextDesignSystemVersion(root: string, systemId: unknown): Promise<string> {
  const systemDir = await existingSystemDir(root, systemId);
  const names = (await listNames(join(systemDir, "versions"))).filter((name) => VERSION_PATTERN.test(name));
  return names.includes("1.0.0") ? `1.${names.length}.0` : "1.0.0";
}

/** The working-copy manifest of a system (row 2893, Remix). */
export async function readDesignSystemManifest(root: string, systemId: unknown): Promise<DesignSystemManifest> {
  return readManifest(await existingSystemDir(root, systemId));
}

/** Replaces the working copy's manifest atomically; immutable versions are never touched. */
export async function writeDesignSystemManifest(root: string, systemId: unknown, manifest: DesignSystemManifest): Promise<void> {
  const systemDir = await existingSystemDir(root, systemId);
  const parsed = designSystemManifestSchema.parse(manifest);
  await writeContainedAtomically(systemDir, `package/${DESIGN_SYSTEM_MANIFEST}`, `${JSON.stringify(parsed, null, 2)}\n`);
}

export async function createDesignSystemVersionIn(
  root: string,
  params: { systemId: unknown; version?: unknown; selection: DesignSystemSelection },
  now: () => number,
): Promise<{ record: DesignSystemVersionRecord; created: boolean }> {
  const systemDir = await existingSystemDir(root, params.systemId);
  return withFileLock(join(systemDir, ...STATE_FILE.split("/")), async () => {
    const manifest = await readManifest(systemDir);
    const state = await readJsonFile<DesignSystemImportState>(systemDir, STATE_FILE);
    const selection = params.selection ?? { tokens: [], components: [], assets: [], fonts: [] };
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
    const rejected: string[] = [];
    const tokens: Record<string, string> = {};
    const tokenLicense = effectiveLicense({}, manifest);
    for (const name of list(selection.tokens)) {
      const value = manifest.tokens[name];
      if (value === undefined) rejected.push(`token ${name}: not in the package`);
      else if (!isSafeTokenValue(value)) rejected.push(`token ${name}: unsafe value`);
      else if (!tokenLicense) rejected.push(`token ${name}: unlicensed — not applied`);
      else tokens[name] = value;
    }
    const wanted: Array<{ kind: DesignSystemVersionFile["kind"]; name: string; path: string; license: string | null }> = [];
    for (const name of list(selection.components)) {
      const item = manifest.components.find((entry) => entry.name === name);
      if (!item) rejected.push(`component ${name}: not in the package`);
      else wanted.push({ kind: "component", name, path: item.path, license: effectiveLicense(item, manifest) });
    }
    for (const path of list(selection.assets)) {
      const item = manifest.assets.find((entry) => entry.path === path);
      if (!item) rejected.push(`asset ${path}: not in the package`);
      else wanted.push({ kind: "asset", name: path, path, license: effectiveLicense(item, manifest) });
    }
    const fonts: DesignSystemVersionRecord["fonts"] = [];
    for (const family of list(selection.fonts)) {
      const item = manifest.fonts.find((entry) => entry.family === family);
      if (!item) rejected.push(`font ${family}: not in the package`);
      else if (!item.path) rejected.push(`font ${family}: network-only font, not available offline`);
      else {
        wanted.push({ kind: "font", name: family, path: item.path, license: effectiveLicense(item, manifest) });
        fonts.push({ family, fallback: item.fallback, path: item.path });
      }
    }
    const files: DesignSystemVersionFile[] = [];
    const contents = new Map<string, Buffer>();
    for (const item of wanted) {
      const label = `${item.kind} ${item.name}`;
      if (!item.license) { rejected.push(`${label}: unlicensed — not applied`); continue; }
      if (!PLAIN_PATH_PATTERN.test(item.path) || RESERVED_PATHS.has(item.path)) { rejected.push(`${label}: unsupported file name`); continue; }
      const data = await readContainedFile(systemDir, `package/${item.path}`).catch(() => null);
      if (!data) { rejected.push(`${label}: file is missing from the imported package`); continue; }
      const problem = packageFileProblem(item.kind, item.path, data);
      if (problem) { rejected.push(`${label}: ${problem}`); continue; }
      const sha256 = sha256Hex(data);
      if (contents.has(item.path)) continue;
      contents.set(item.path, data);
      files.push({
        kind: item.kind, name: item.name, path: item.path, sha256, size: data.length, license: item.license,
        importId: state?.importId ?? null, archiveSha256: state?.archiveSha256 ?? null,
        editedAfterImport: state?.files[item.path] !== sha256,
      });
    }
    if (Object.keys(tokens).length + files.length === 0) rejected.push("nothing is selected");
    if (files.length + 1 > DESIGN_SYSTEM_LIMITS.maxAppliedFiles) rejected.push(`more than ${DESIGN_SYSTEM_LIMITS.maxAppliedFiles - 1} files are selected`);
    const version = params.version ?? manifest.version;
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) rejected.push("invalid version name");
    if (rejected.length > 0) throw new Error(`The version was not created: ${rejected.join("; ")}.`);
    const versionName = version as string;
    const draft = { systemId: manifest.id, version: versionName, tokens, fonts };
    const tokensCss = designSystemTokensCss(draft);
    const record: DesignSystemVersionRecord = {
      schema: 1, ...draft, name: manifest.name, createdAt: now(), license: manifest.license ?? null,
      files, tokensCssSha256: sha256Hex(tokensCss),
    };
    const existing = await readVersionRecord(systemDir, versionName);
    if (existing) {
      if (versionContentKey(existing) === versionContentKey(record)) return { record: existing, created: false };
      throw new Error(`Version ${versionName} already exists with different content. Choose a new version name.`);
    }
    const versionsDir = await containedDir(systemDir, ["versions"]);
    const temp = `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const tempDir = await containedDir(versionsDir, [temp]);
    try {
      for (const file of files) await writeContainedAtomically(tempDir, file.path, contents.get(file.path)!);
      await writeContainedAtomically(tempDir, "tokens.css", tokensCss);
      await writeContainedAtomically(tempDir, "version.json", `${JSON.stringify(record, null, 2)}\n`);
      await rename(tempDir, join(versionsDir, versionName));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
    return { record, created: true };
  });
}

/** Copies the version next to the page, links it in the page's design-system block and returns the page path. */
export async function applyDesignSystemFiles(
  root: string,
  params: { artifactPath: unknown; systemId: unknown; version: unknown },
): Promise<{ path: string; changed: boolean }> {
  if (typeof params.artifactPath !== "string" || !isAbsolute(params.artifactPath)) throw new Error("Choose an HTML artifact.");
  const page = await realpath(params.artifactPath);
  if (!page.startsWith(`${root}/`)) throw new Error("The artifact must belong to this project.");
  if (!["html", "htm"].includes(fileExtension(page)) || !(await stat(page)).isFile()) {
    throw new Error("Design systems apply to HTML artifacts.");
  }
  const systemDir = await existingSystemDir(root, params.systemId);
  const record = await readVersionRecord(systemDir, params.version);
  if (!record || record.schema !== 1) throw new Error("That design-system version does not exist.");
  const versionDir = join(systemDir, "versions", record.version);
  const expected = [
    { path: "tokens.css", sha256: record.tokensCssSha256 },
    ...record.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
  ];
  const label = `${record.systemId}@${record.version}`;
  const pageDir = dirname(page);
  const target = await containedDir(pageDir, [DESIGN_SYSTEM_APPLIED_FOLDER, label]);
  for (const file of expected) {
    if (!PLAIN_PATH_PATTERN.test(file.path)) throw new Error(`Unsupported file name in the version: ${file.path}`);
    const source = await readContainedFile(versionDir, file.path);
    if (!source || sha256Hex(source) !== file.sha256) throw new Error(`Version ${label} was changed on disk (${file.path}); create a new version.`);
    const copy = await readContainedFile(target, file.path);
    if (copy && sha256Hex(copy) !== file.sha256) {
      throw new Error(`${DESIGN_SYSTEM_APPLIED_FOLDER}/${label}/${file.path} was edited next to the page; it was kept and nothing was applied.`);
    }
    if (!copy) await writeContainedAtomically(target, file.path, source);
  }
  const href = (path: string) => `${DESIGN_SYSTEM_APPLIED_FOLDER}/${label}/${path}`;
  const lines = [`<link rel="stylesheet" href="${href("tokens.css")}" data-orvlet-design-system="${label}">`];
  for (const file of record.files) {
    if (file.kind === "component") lines.push(`<link rel="stylesheet" href="${href(file.path)}">`);
    else if (file.kind === "font") lines.push(`<link rel="preload" href="${href(file.path)}" as="font" type="font/${fileExtension(file.path)}" crossorigin>`);
    else lines.push(`<link rel="preload" href="${href(file.path)}" as="image">`);
  }
  const before = (await readContainedFile(pageDir, basename(page)))!.toString("utf8");
  const after = replaceDesignSystemBlock(before, lines.join("\n"));
  if (after !== before) await writeContainedAtomically(pageDir, basename(page), after);
  return { path: page, changed: after !== before };
}

export async function listDesignSystemsIn(root: string): Promise<DesignSystemSummary[]> {
  const folder = join(root, ...DESIGN_SYSTEMS_FOLDER.split("/"));
  const info = await lstat(folder).catch(() => null);
  if (!info?.isDirectory()) return [];
  const result: DesignSystemSummary[] = [];
  for (const systemId of await listNames(folder)) {
    if (!DESIGN_SYSTEM_ID_PATTERN.test(systemId)) continue;
    const systemDir = await existingSystemDir(root, systemId).catch(() => null);
    if (!systemDir) continue;
    const manifest = await readManifest(systemDir).catch(() => null);
    const reportNames = (await readdir(join(systemDir, ".import", "reports")).catch(() => [] as string[]))
      .filter((name) => name.endsWith(".json")).sort().reverse().slice(0, 10);
    const reports: DesignSystemImportReport[] = [];
    for (const name of reportNames) {
      const report = await readJsonFile<DesignSystemImportReport>(systemDir, `.import/reports/${name}`);
      if (report) reports.push(report);
    }
    const versions = (await listNames(join(systemDir, "versions"))).filter((name) => VERSION_PATTERN.test(name));
    result.push({
      systemId,
      name: manifest?.name ?? systemId,
      version: manifest?.version ?? "",
      tokens: manifest?.tokens ?? {},
      resources: manifest ? designSystemResources(manifest) : [],
      items: reports[0]?.items ?? [],
      versions,
      reports,
    });
  }
  return result;
}
