// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Site build (specs/user-owned-sites.md, "The site folder", "Build and preview"): one self-contained
// HTML page with local assets inlined and data sections rendered now from the user's own sources.
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";
import { parseCsv } from "../analytics/analyticsSources.js";
import { DomainError, sha256Text } from "../domain-workspace/store.js";

export const SITE_CONFIG = "orvlet-site.json";
const SECTION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const MAX_SECTIONS = 32;
const MAX_DATA_BYTES = 20 * 1024 * 1024;
const MAX_ASSETS = 200;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024 * 1024;

export type SourceKind = "csv" | "tsv" | "json" | "sqlite";
export interface DataSource {
  id: string;
  source: { kind: SourceKind; path: string; query?: string };
}
export interface SiteConfig {
  name: string;
  entry: string;
  data: DataSource[];
}

export interface BuildReport {
  name: string;
  entry: string;
  pageBytes: number;
  assets: { ref: string; bytes: number }[];
  external: string[];
  sections: { id: string; kind: SourceKind; rows: number | null; bytes: number; sourceSha256: string }[];
  findings: { page: number; sections: Record<string, number> };
}
export interface SiteBuild {
  /** The page without data (the app of a passphrase site). */
  app: string;
  /** Rendered sections, after `--redact` when asked. */
  sections: Record<string, unknown>;
  report: BuildReport;
}

export async function readSiteConfig(folder: string): Promise<SiteConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(folder, SITE_CONFIG), "utf8"));
  } catch {
    throw new DomainError("invalid_input", `${join(folder, SITE_CONFIG)} is missing or not valid JSON.`);
  }
  const c = raw as Partial<SiteConfig>;
  if (typeof c.name !== "string" || !c.name.trim() || c.name.length > 200) throw new DomainError("invalid_input", "orvlet-site.json needs a name.");
  const entry = typeof c.entry === "string" ? c.entry : "index.html";
  const data = Array.isArray(c.data) ? c.data : [];
  if (data.length > MAX_SECTIONS) throw new DomainError("invalid_input", `A site has at most ${MAX_SECTIONS} data sections.`);
  const seen = new Set<string>();
  for (const d of data) {
    if (!d || typeof d.id !== "string" || !SECTION_ID.test(d.id) || seen.has(d.id)) throw new DomainError("invalid_input", `Data section ids must be unique and match ${SECTION_ID.source}.`);
    seen.add(d.id);
    const kind = d.source?.kind;
    if (kind !== "csv" && kind !== "tsv" && kind !== "json" && kind !== "sqlite") throw new DomainError("invalid_input", `Section ${d.id}: kind must be csv, tsv, json or sqlite.`);
    if (typeof d.source.path !== "string" || !d.source.path) throw new DomainError("invalid_input", `Section ${d.id} needs a path.`);
    if (kind === "sqlite" && (typeof d.source.query !== "string" || !/^\s*(select|with)\b/iu.test(d.source.query) || /;\s*\S/u.test(d.source.query))) {
      throw new DomainError("invalid_input", `Section ${d.id}: query must be one SELECT or WITH statement.`);
    }
  }
  return { name: c.name.trim(), entry, data: data as DataSource[] };
}

/** A path inside the site folder (no `..`, no link leaving it). */
async function insideFolder(folder: string, ref: string): Promise<string> {
  const root = await realpath(folder);
  const candidate = resolve(root, decodeURIComponent(ref.split(/[?#]/u)[0]!));
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new DomainError("not_found", `The site file ${ref} is missing.`);
  }
  if (real !== root && !real.startsWith(root + sep)) throw new DomainError("refused", `${ref} is outside the site folder.`);
  return real;
}

const isExternal = (ref: string) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(ref) && !/^data:/iu.test(ref);
const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon" };

export const escapeScript = (text: string) => text.replace(/<\/(script)/giu, "<\\/$1").replace(/<!--/gu, "<\\!--");

/** Inlines local scripts, stylesheets and images; lists other hosts' references. */
async function inlineAssets(folder: string, html: string, report: BuildReport): Promise<string> {
  let totalBytes = 0;
  const load = async (ref: string) => {
    if (report.assets.length >= MAX_ASSETS) throw new DomainError("invalid_input", `A site has at most ${MAX_ASSETS} local assets.`);
    const path = await insideFolder(folder, ref);
    const bytes = await readFile(path);
    totalBytes += bytes.length;
    if (totalBytes > MAX_ASSET_BYTES) throw new DomainError("invalid_input", "The site's assets are larger than 20 MiB.");
    report.assets.push({ ref, bytes: bytes.length });
    return { path, bytes };
  };
  const pieces: string[] = [];
  const pattern = /<script\b([^>]*?)\bsrc\s*=\s*(["'])([^"']+)\2([^>]*)>\s*<\/script>|<link\b([^>]*?)>|<img\b([^>]*?)\bsrc\s*=\s*(["'])([^"']+)\7([^>]*)>/giu;
  let last = 0;
  for (let m = pattern.exec(html); m; m = pattern.exec(html)) {
    pieces.push(html.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[3] !== undefined) {
      const ref = m[3];
      if (isExternal(ref)) {
        report.external.push(ref);
        pieces.push(m[0]);
      } else {
        const { bytes } = await load(ref);
        pieces.push(`<script${m[1]}${m[4]}>${escapeScript(bytes.toString("utf8"))}</script>`);
      }
    } else if (m[5] !== undefined) {
      const attrs = m[5];
      const href = /\bhref\s*=\s*(["'])([^"']+)\1/iu.exec(attrs)?.[2];
      if (!/\brel\s*=\s*(["'])stylesheet\1/iu.test(attrs) || !href) pieces.push(m[0]);
      else if (isExternal(href)) {
        report.external.push(href);
        pieces.push(m[0]);
      } else {
        const { bytes } = await load(href);
        pieces.push(`<style>${bytes.toString("utf8").replace(/<\/(style)/giu, "<\\/$1")}</style>`);
      }
    } else {
      const ref = m[8]!;
      if (isExternal(ref) || /^data:/iu.test(ref)) {
        if (isExternal(ref)) report.external.push(ref);
        pieces.push(m[0]);
      } else {
        const { path, bytes } = await load(ref);
        const mime = MIME[extname(path).toLowerCase()];
        if (!mime) throw new DomainError("invalid_input", `${ref} is not a supported image type.`);
        pieces.push(`<img${m[6]}src="data:${mime};base64,${bytes.toString("base64")}"${m[9]}>`);
      }
    }
  }
  pieces.push(html.slice(last));
  return pieces.join("");
}

function expandPath(folder: string, path: string, env: NodeJS.ProcessEnv): string {
  if (path === "~" || path.startsWith("~/")) return join(env.HOME?.trim() || homedir(), path.slice(1));
  return isAbsolute(path) ? path : resolve(folder, path);
}

function plain(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return value;
}

async function renderSection(folder: string, d: DataSource, env: NodeJS.ProcessEnv): Promise<{ value: unknown; rows: number | null; sha: string }> {
  const path = expandPath(folder, d.source.path, env);
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new DomainError("not_found", `The source of section ${d.id} is missing.`);
  }
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) throw new DomainError("invalid_input", `The source of section ${d.id} must be a regular file of at most 256 MiB.`);
  const bytes = await readFile(path);
  const sha = sha256Text(bytes);
  if (d.source.kind === "json") {
    try {
      return { value: JSON.parse(bytes.toString("utf8")), rows: null, sha };
    } catch {
      throw new DomainError("invalid_input", `The source of section ${d.id} is not valid JSON.`);
    }
  }
  if (d.source.kind === "csv" || d.source.kind === "tsv") {
    const grid = parseCsv(bytes.toString("utf8"), d.source.kind === "tsv" ? "\t" : ",");
    const header = (grid[0] ?? []).map((h) => h.trim());
    if (header.length === 0 || header.some((h) => !h) || new Set(header).size !== header.length) {
      throw new DomainError("invalid_input", `The source of section ${d.id} needs a header row of unique column names.`);
    }
    const rows = grid.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
    return { value: rows, rows: rows.length, sha };
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    throw new DomainError("invalid_input", `The source of section ${d.id} is not a SQLite database.`);
  }
  try {
    const rows = (db.prepare(d.source.query!).all() as Record<string, unknown>[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, plain(v)])));
    return { value: rows, rows: rows.length, sha };
  } catch (error) {
    throw new DomainError("invalid_input", `The query of section ${d.id} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db.close();
  }
}

/** Redacts every string (keys included) of a JSON value; returns the count of replaced values. */
function redactValue(value: unknown): { value: unknown; count: number } {
  if (typeof value === "string") {
    const r = redactSecretTextWithCount(value);
    return { value: r.text, count: r.redactions };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const out = value.map((v) => {
      const r = redactValue(v);
      count += r.count;
      return r.value;
    });
    return { value: out, count };
  }
  if (value && typeof value === "object") {
    let count = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const rk = redactSecretTextWithCount(k);
      const rv = redactValue(v);
      count += rk.redactions + rv.count;
      out[rk.text] = rv.value;
    }
    return { value: out, count };
  }
  return { value, count: 0 };
}

export function dataScript(sections: Record<string, unknown>): string {
  const json = JSON.stringify(sections).replace(/</gu, "\\u003c").replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
  return `<script>window.ORVLET_SITE_DATA=${json};</script>`;
}

/** Inserts `script` right after `<head …>` (or at the start of the page). */
export function injectHead(html: string, script: string): string {
  const head = /<head\b[^>]*>/iu.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
  return script + html;
}

export async function buildSite(folder: string, env: NodeJS.ProcessEnv, options: { redact: boolean }): Promise<SiteBuild> {
  const config = await readSiteConfig(folder);
  const entryPath = await insideFolder(folder, config.entry);
  const report: BuildReport = { name: config.name, entry: relative(await realpath(folder), entryPath), pageBytes: 0, assets: [], external: [], sections: [], findings: { page: 0, sections: {} } };
  let app = await inlineAssets(folder, await readFile(entryPath, "utf8"), report);
  const pageScan = redactSecretTextWithCount(app);
  report.findings.page = pageScan.redactions;
  if (options.redact) app = pageScan.text;
  const sections: Record<string, unknown> = {};
  let dataBytes = 0;
  for (const d of config.data) {
    const rendered = await renderSection(folder, d, env);
    const scanned = redactValue(rendered.value);
    report.findings.sections[d.id] = scanned.count;
    sections[d.id] = options.redact ? scanned.value : rendered.value;
    const bytes = Buffer.byteLength(JSON.stringify(sections[d.id]));
    dataBytes += bytes;
    if (dataBytes > MAX_DATA_BYTES) throw new DomainError("invalid_input", "The rendered data is larger than 20 MiB.");
    report.sections.push({ id: d.id, kind: d.source.kind, rows: rendered.rows, bytes, sourceSha256: rendered.sha });
  }
  report.pageBytes = Buffer.byteLength(app);
  report.external = [...new Set(report.external)];
  return { app, sections, report };
}

export const totalFindings = (report: BuildReport) => report.findings.page + Object.values(report.findings.sections).reduce((a, b) => a + b, 0);
