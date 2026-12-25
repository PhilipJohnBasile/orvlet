// Design system from the user's codebase (specs/design-mode.md, "Design systems (row 2893)"):
// collects candidate token files inside the workspace and publishes reviewed tokens as a package
// that the ordinary import and version code accepts.
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { crc32 } from "node:zlib";
import { isCodebaseDesignFile } from "@orvlet/shared/design-system-extract";
import type { DesignSourceFinding } from "@orvlet/shared/design-system-extract";
import {
  DESIGN_SYSTEM_ID_PATTERN,
  DESIGN_SYSTEM_LIMITS,
  DESIGN_SYSTEM_MANIFEST,
  DESIGN_SYSTEMS_FOLDER,
  isSafeTokenValue,
  type DesignSystemImportReport,
  type DesignSystemVersionRecord,
} from "@orvlet/shared/design-systems";
import { binarySourceFinding } from "./designSystemSourceFiles.js";
import { importDesignSystemArchive } from "./designSystemImport.js";
import { createDesignSystemVersionIn } from "./designSystemVersions.js";
import { listNames } from "./designSystemFiles.js";

export const CODEBASE_SCAN_LIMITS = { maxFiles: 40, maxFileBytes: 256 * 1024, maxDirectories: 4_000, maxDepth: 8, maxSources: 16, maxSourceBytes: 4 * 1024 * 1024 } as const;
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "bower_components"]);
const CODEBASE_LICENSE = "LicenseRef-workspace-codebase";
const SOURCE_FILE = /\.(?:png|svg|jpe?g|webp|avif|gif|ico|aco|ase|pptx|pptm|sketch)$/i;

function rank(path: string): number {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  const depth = path.split("/").length;
  let score = depth * 2;
  if (name.startsWith("tailwind.config")) score -= 20;
  else if (/^(?:theme|tokens|design-tokens)\.json$/.test(name)) score -= 18;
  else if (SOURCE_FILE.test(name)) score -= 6;
  else if (/theme|token|variable|global|root|base|index|app|main/.test(name)) score -= 10;
  return score;
}

/** Candidate files for extraction: bounded, no links, nothing outside the workspace after realpath. */
export async function collectCodebaseDesignFiles(root: string): Promise<{ files: Array<{ path: string; content: string }>; findings: DesignSourceFinding[]; warnings: string[] }> {
  const found: string[] = [];
  const warnings: string[] = [];
  let directories = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (++directories > CODEBASE_SCAN_LIMITS.maxDirectories) {
      warnings.push("The folder tree is large; scanning stopped early.");
      break;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const path = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name) || path === DESIGN_SYSTEMS_FOLDER) continue;
        if (depth < CODEBASE_SCAN_LIMITS.maxDepth) queue.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && (isCodebaseDesignFile(path) || SOURCE_FILE.test(path))) {
        found.push(path);
      }
    }
  }
  found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const files: Array<{ path: string; content: string }> = [];
  const findings: DesignSourceFinding[] = [];
  let sources = 0;
  const contained = async (full: string): Promise<string | null> => {
    const real = await realpath(full).catch(() => null);
    if (!real || !(real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) return null;
    return real;
  };
  for (const path of found) {
    const full = join(root, ...path.split("/"));
    const isSource = SOURCE_FILE.test(path);
    if (!isSource && files.length >= CODEBASE_SCAN_LIMITS.maxFiles) {
      warnings.push(`More than ${CODEBASE_SCAN_LIMITS.maxFiles} candidate files; the rest were not read.`);
      break;
    }
    if (isSource && sources >= CODEBASE_SCAN_LIMITS.maxSources) continue;
    const info = await lstat(full).catch(() => null);
    if (!info?.isFile()) continue;
    const limit = isSource ? CODEBASE_SCAN_LIMITS.maxSourceBytes : CODEBASE_SCAN_LIMITS.maxFileBytes;
    if (info.size > limit) {
      warnings.push(`${path}: larger than ${Math.round(limit / 1024)} KB; skipped.`);
      continue;
    }
    const real = await contained(full);
    if (!real) continue;
    const bytes = await readFile(real);
    if (isSource) {
      sources += 1;
      findings.push(binarySourceFinding(path, bytes));
      continue;
    }
    files.push({ path, content: bytes.toString("utf8") });
  }
  return { files, findings, warnings };
}

function storedZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + entry.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export interface PublishCodebaseDesignSystemParams {
  name?: unknown;
  systemId?: unknown;
  version?: unknown;
  tokens?: unknown;
  components?: unknown;
}

function safeComponentCss(css: string): boolean {
  return css.length > 0 && css.length <= 4_000 && !/url\s*\(|@import|expression\s*\(|javascript:|<|>/iu.test(css) && !/[{}]/u.test(css.replace(/^[^{]*\{/u, "").replace(/\}\s*$/u, ""));
}

export function systemIdFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/g, "") || "codebase";
}

/** Writes the reviewed tokens as a package, imports it and creates a version holding every token. */
export async function publishCodebaseDesignSystem(
  root: string,
  params: PublishCodebaseDesignSystemParams,
  now: () => number,
): Promise<{ report: DesignSystemImportReport; record: DesignSystemVersionRecord; created: boolean }> {
  const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 120) : "Codebase design system";
  const systemId = typeof params.systemId === "string" && params.systemId ? params.systemId : systemIdFromName(name);
  if (!DESIGN_SYSTEM_ID_PATTERN.test(systemId)) throw new Error("The design-system id must be lowercase letters, digits and hyphens.");
  if (!Array.isArray(params.tokens) || params.tokens.length === 0) throw new Error("There are no tokens to publish.");
  if (params.tokens.length > DESIGN_SYSTEM_LIMITS.maxTokens) throw new Error(`A design system holds at most ${DESIGN_SYSTEM_LIMITS.maxTokens} tokens.`);
  const tokens: Record<string, string> = {};
  const sources: Record<string, { path: string; line: number }> = {};
  for (const raw of params.tokens as unknown[]) {
    const token = raw as { name?: unknown; value?: unknown; source?: { path?: unknown; line?: unknown } };
    if (typeof token?.name !== "string" || typeof token.value !== "string") throw new Error("Each token needs a name and a value.");
    if (!isSafeTokenValue(token.value)) throw new Error(`Token ${token.name} has a value that could load a resource or leave its declaration.`);
    tokens[token.name] = token.value;
    if (typeof token.source?.path === "string" && typeof token.source.line === "number") {
      sources[token.name] = { path: token.source.path.slice(0, 300), line: Math.max(0, Math.trunc(token.source.line)) };
    }
  }
  const existing = await listNames(join(root, ...DESIGN_SYSTEMS_FOLDER.split("/"), systemId, "versions"));
  const version = typeof params.version === "string" && params.version.trim() ? params.version.trim() : existing.includes("1.0.0") ? `1.${existing.length}.0` : "1.0.0";
  const componentEntries: Array<{ name: string; path: string; data: Buffer }> = [];
  if (params.components !== undefined && !Array.isArray(params.components)) throw new Error("The components must be a list.");
  for (const raw of (params.components ?? []) as unknown[]) {
    const component = raw as { name?: unknown; css?: unknown };
    if (typeof component?.name !== "string" || !/^[a-z0-9][a-z0-9.-]*$/u.test(component.name)) throw new Error("Each component needs a lowercase name.");
    if (typeof component.css !== "string" || !safeComponentCss(component.css)) throw new Error(`Component ${component.name} has styles that cannot be published.`);
    if (componentEntries.some((entry) => entry.name === component.name)) continue;
    componentEntries.push({ name: component.name, path: `components/${component.name}.css`, data: Buffer.from(component.css, "utf8") });
    if (componentEntries.length >= DESIGN_SYSTEM_LIMITS.maxItemsPerKind) break;
  }
  const manifest = {
    schema: 1,
    id: systemId,
    name,
    version,
    license: CODEBASE_LICENSE,
    tokens,
    sources,
    components: componentEntries.map((entry) => ({ name: entry.name, path: entry.path, license: CODEBASE_LICENSE })),
    assets: [],
    fonts: [],
  };
  const folder = await mkdtemp(join(tmpdir(), "orvlet-codebase-ds-"));
  try {
    const archivePath = join(folder, `${systemId}.zip`);
    await writeFile(archivePath, storedZip([{ name: DESIGN_SYSTEM_MANIFEST, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") }, ...componentEntries.map((entry) => ({ name: entry.path, data: entry.data }))]));
    const report = await importDesignSystemArchive(root, archivePath, now);
    if (report.refused) throw new Error(`The design system was refused: ${report.refused}`);
    const { record, created } = await createDesignSystemVersionIn(
      root,
      { systemId, version, selection: { tokens: Object.keys(tokens), components: componentEntries.map((entry) => entry.name), assets: [], fonts: [] } },
      now,
    );
    return { report, record, created };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
