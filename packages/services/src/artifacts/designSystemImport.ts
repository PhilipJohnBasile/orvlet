// Non-destructive design-system package import (specs/design-systems.md, "Import").
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { withFileLock } from "@orvlet/shared/node";
import {
  ASSET_EXTENSIONS,
  DESIGN_SYSTEM_LIMITS,
  DESIGN_SYSTEM_MANIFEST,
  DESIGN_SYSTEMS_FOLDER,
  FONT_EXTENSIONS,
  designSystemManifestSchema,
  effectiveLicense,
  fileExtension,
  isSafeTokenValue,
  type DesignSystemImportItem,
  type DesignSystemImportReport,
  type DesignSystemManifest,
} from "@orvlet/shared/design-systems";
import { readDesignSystemArchive, type DesignSystemArchiveEntry } from "./designSystemArchive.js";
import {
  containedDir,
  readContainedFile,
  readJsonFile,
  sha256Hex,
  writeContainedAtomically,
} from "./designSystemFiles.js";

export interface DesignSystemImportState {
  schema: 1;
  archiveSha256: string;
  importId: string;
  /** SHA-256 of every package file as the last import wrote or confirmed it. */
  files: Record<string, string>;
  /** Incoming SHA-256 already kept for review, per conflicting path. */
  conflicts: Record<string, string>;
}

export const STATE_FILE = ".import/state.json";

/** Why a package file cannot be used, or null when it can. */
export function packageFileProblem(kind: "component" | "asset" | "font", path: string, data: Buffer): string | null {
  const extension = fileExtension(path);
  if (data.length > DESIGN_SYSTEM_LIMITS.fileMaxBytes) return "file is too large";
  if (kind === "component") {
    if (extension !== "css") return "components must be .css files";
    const text = data.toString("utf8");
    if (/@import|url\s*\(/i.test(text)) return "stylesheet loads another resource (@import or url())";
    return null;
  }
  if (kind === "font") return (FONT_EXTENSIONS as readonly string[]).includes(extension) ? null : "unsupported font type";
  if (!(ASSET_EXTENSIONS as readonly string[]).includes(extension)) return "unsupported asset type";
  if (extension === "svg") {
    const text = data.toString("utf8");
    if (/<script\b/i.test(text)) return "SVG contains a script";
    if (/(?:href|src)\s*=\s*["']?\s*(?:https?:)?\/\//i.test(text)) return "SVG references a network resource";
  }
  return null;
}

interface PlannedFile {
  kind: DesignSystemImportItem["kind"];
  name: string;
  path: string;
  data: Buffer;
  license: string | null;
}

function refusedReport(base: Omit<DesignSystemImportReport, "noop" | "items" | "systemId" | "version">, refused: string, items: DesignSystemImportItem[] = []): DesignSystemImportReport {
  return { ...base, systemId: null, version: null, noop: true, refused, items };
}

export async function importDesignSystemArchive(root: string, archivePath: unknown, now: () => number): Promise<DesignSystemImportReport> {
  if (typeof archivePath !== "string" || !isAbsolute(archivePath)) throw new Error("Choose a package archive.");
  const info = await lstat(archivePath).catch(() => null);
  if (!info?.isFile()) throw new Error("The package must be a regular file, not a link or folder.");
  if (info.size > DESIGN_SYSTEM_LIMITS.archiveMaxBytes) throw new Error("The package archive is larger than 32 MiB.");
  const bytes = await readFile(archivePath, { flag: "r" });
  const archiveSha256Before = sha256Hex(bytes);
  const createdAt = now();
  const importId = `${new Date(createdAt).toISOString().replace(/[-:.]/g, "")}-${archiveSha256Before.slice(0, 8)}`;
  const base = { importId, archivePath, archiveSha256Before, archiveSha256After: archiveSha256Before, createdAt };

  let archive: ReturnType<typeof readDesignSystemArchive>;
  try {
    archive = readDesignSystemArchive(bytes);
  } catch (error) {
    return refusedReport(base, error instanceof Error ? error.message : String(error));
  }
  const items: DesignSystemImportItem[] = archive.entries
    .filter((entry) => entry.refused)
    .map((entry) => ({ kind: "entry", name: entry.path, outcome: "refused", detail: entry.refused! }));
  const accepted = archive.entries.filter((entry) => !entry.refused);
  // The manifest sits at the root, or inside one top-level folder that holds everything.
  let prefix = "";
  if (!accepted.some((entry) => entry.path === DESIGN_SYSTEM_MANIFEST)) {
    const nested = accepted.find((entry) => /^[^/]+\/design-system\.json$/.test(entry.path));
    const candidate = nested ? nested.path.slice(0, nested.path.indexOf("/") + 1) : "";
    if (!candidate || !accepted.every((entry) => entry.path.startsWith(candidate))) {
      return refusedReport(base, `The archive has no ${DESIGN_SYSTEM_MANIFEST} at its root.`, items);
    }
    prefix = candidate;
  }
  const byPath = new Map<string, DesignSystemArchiveEntry>(accepted.map((entry) => [entry.path.slice(prefix.length), entry]));
  const used = new Set<string>([DESIGN_SYSTEM_MANIFEST]);
  const readEntry = async (path: string): Promise<Buffer | string> => {
    const entry = byPath.get(path);
    if (!entry) return "missing";
    try {
      return await archive.read(entry);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  const manifestBytes = await readEntry(DESIGN_SYSTEM_MANIFEST);
  if (typeof manifestBytes === "string") return refusedReport(base, `${DESIGN_SYSTEM_MANIFEST}: ${manifestBytes}`, items);
  let manifest: DesignSystemManifest;
  try {
    manifest = designSystemManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8").replace(/^﻿/u, "")));
  } catch (error) {
    return refusedReport(base, `${DESIGN_SYSTEM_MANIFEST} is not a valid design-system manifest: ${error instanceof Error ? error.message.slice(0, 500) : String(error)}`, items);
  }

  const planned: PlannedFile[] = [{ kind: "manifest", name: DESIGN_SYSTEM_MANIFEST, path: DESIGN_SYSTEM_MANIFEST, data: manifestBytes, license: manifest.license ?? null }];
  const unwritten: DesignSystemImportItem[] = [];
  for (const [name, value] of Object.entries(manifest.tokens)) {
    if (!isSafeTokenValue(value)) unwritten.push({ kind: "token", name, outcome: "refused", detail: "value could load a resource or leave its declaration" });
  }
  const files: Array<{ kind: "component" | "asset" | "font"; name: string; path: string; license: string | null }> = [
    ...manifest.components.map((item) => ({ kind: "component" as const, name: item.name, path: item.path, license: effectiveLicense(item, manifest) })),
    ...manifest.assets.map((item) => ({ kind: "asset" as const, name: item.path, path: item.path, license: effectiveLicense(item, manifest) })),
  ];
  for (const font of manifest.fonts) {
    if (font.path) files.push({ kind: "font", name: font.family, path: font.path, license: effectiveLicense(font, manifest) });
    else unwritten.push({
      kind: "font",
      name: font.family,
      outcome: "network-unavailable",
      detail: font.url ? `only available at ${font.url.slice(0, 200)}; not fetched, the fallback "${font.fallback}" is used` : `no file; the fallback "${font.fallback}" is used`,
    });
  }
  for (const file of files) {
    used.add(file.path);
    const data = await readEntry(file.path);
    if (typeof data === "string") {
      unwritten.push({ kind: file.kind, name: file.name, outcome: data === "missing" ? "missing" : "refused", detail: data === "missing" ? `${file.path} is not in the archive` : data });
      continue;
    }
    const problem = packageFileProblem(file.kind, file.path, data);
    if (problem) unwritten.push({ kind: file.kind, name: file.name, outcome: "refused", detail: problem, sha256: sha256Hex(data) });
    else planned.push({ kind: file.kind, name: file.name, path: file.path, data, license: file.license });
  }
  for (const path of byPath.keys()) {
    if (!used.has(path)) unwritten.push({ kind: "entry", name: path, outcome: "unsupported", detail: "not declared by the manifest; left in the original archive" });
  }
  // A package that changed while it was read is not imported.
  if (sha256Hex(await readFile(archivePath)) !== archiveSha256Before) {
    return refusedReport(base, "The archive changed while it was being read.", items);
  }

  const systemDir = await containedDir(root, [...DESIGN_SYSTEMS_FOLDER.split("/"), manifest.id]);
  return withFileLock(`${systemDir}/${STATE_FILE}`, async () => {
    const state = (await readJsonFile<DesignSystemImportState>(systemDir, STATE_FILE)) ?? null;
    const previous: DesignSystemImportState = state?.schema === 1 ? state : { schema: 1, archiveSha256: "", importId: "", files: {}, conflicts: {} };
    const next: DesignSystemImportState = { schema: 1, archiveSha256: archiveSha256Before, importId, files: { ...previous.files }, conflicts: { ...previous.conflicts } };
    const writes: Array<{ path: string; data: Buffer }> = [];
    const written: DesignSystemImportItem[] = [];
    for (const file of planned) {
      const incoming = sha256Hex(file.data);
      let current: Buffer | null | "invalid";
      try {
        current = await readContainedFile(systemDir, `package/${file.path}`);
      } catch {
        current = "invalid";
      }
      const currentSha = current && current !== "invalid" ? sha256Hex(current) : null;
      const baseSha = previous.files[file.path];
      let outcome: DesignSystemImportItem["outcome"];
      let reviewPath: string | undefined;
      if (currentSha === incoming) {
        outcome = "unchanged";
        next.files[file.path] = incoming;
        delete next.conflicts[file.path];
      } else if (current === null && baseSha === undefined) {
        outcome = "added";
      } else if (currentSha !== null && currentSha === baseSha) {
        outcome = "updated";
      } else {
        // Edited or deleted by the user: keep it, and keep the incoming copy for review once.
        outcome = "conflict";
        if (previous.conflicts[file.path] !== incoming) {
          reviewPath = `.import/review/${importId}/${file.path}`;
          writes.push({ path: reviewPath, data: file.data });
          next.conflicts[file.path] = incoming;
        }
      }
      if (outcome === "added" || outcome === "updated") {
        writes.push({ path: `package/${file.path}`, data: file.data });
        next.files[file.path] = incoming;
      }
      const licensed = file.kind === "manifest" || file.license !== null;
      written.push({
        kind: file.kind,
        name: file.name,
        outcome: licensed ? outcome : "unlicensed",
        sha256: incoming,
        ...(file.kind === "manifest" ? {} : { license: file.license }),
        ...(licensed ? {} : { detail: `unlicensed — not applied (${outcome})` }),
        ...(outcome === "conflict" ? { detail: `${licensed ? "" : "unlicensed — not applied; "}the edited destination was kept${reviewPath ? `; incoming copy at ${reviewPath}` : "; the incoming copy is already kept for review"}` } : {}),
        ...(reviewPath ? { reviewPath } : {}),
      });
    }
    // Every safe token gets an outcome: it lives in the manifest, so it follows the manifest's write.
    const manifestOutcome = written.find((item) => item.kind === "manifest")?.outcome ?? "unchanged";
    const tokenLicense = effectiveLicense({}, manifest);
    for (const [name, value] of Object.entries(manifest.tokens)) {
      if (!isSafeTokenValue(value)) continue;
      written.push(tokenLicense
        ? { kind: "token", name, outcome: manifestOutcome, license: tokenLicense }
        : { kind: "token", name, outcome: "unlicensed", license: null, detail: `unlicensed — not applied (${manifestOutcome})` });
    }
    const report: DesignSystemImportReport = {
      ...base,
      systemId: manifest.id,
      version: manifest.version,
      noop: writes.length === 0 && previous.archiveSha256 === archiveSha256Before,
      items: [...written, ...unwritten, ...items],
    };
    if (report.noop) return report;
    for (const write of writes) await writeContainedAtomically(systemDir, write.path, write.data);
    report.archiveSha256After = sha256Hex(await readFile(archivePath));
    await writeContainedAtomically(systemDir, `.import/reports/${importId}.json`, `${JSON.stringify(report, null, 2)}\n`);
    await writeContainedAtomically(systemDir, STATE_FILE, `${JSON.stringify(next, null, 2)}\n`);
    return report;
  });
}
