// Sharing a design as a local file bundle (specs/design-mode.md, row 2897). Pure helpers plus the guarded-write sequence over a
// structural file-service port, so it is testable without the app. Access levels are advisory metadata: nothing here authenticates anyone.
import { toStandaloneHtml } from "@orvlet/shared/design-export-html";

export type DesignShareAccess = "view" | "comment" | "edit";
export const DESIGN_SHARE_ACCESS: readonly DesignShareAccess[] = ["view", "comment", "edit"];
export const DESIGN_SHARE_ADVISORY =
  "Access levels in a file bundle are advisory metadata only: anyone who has the files can open and change them. The LAN link enforces each person's view, comment or edit identity while the app is open.";
export const DESIGN_SHARE_LAN_NOTE = "LAN link: a local listener served by this Mac while the app is open, with one random link per person.";
const LOG_CAP = 200;

export interface DesignShareRevision {
  at: string;
  author: string;
  kind: string;
  sha256?: string;
}
export interface DesignShareRecord {
  version: 1;
  advisory: string;
  access: DesignShareAccess;
  author: string;
  createdAt: string;
  design: string;
  revisions: DesignShareRevision[];
}

const sepOf = (path: string): string => (path.includes("\\") && !path.includes("/") ? "\\" : "/");
export const dirOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
export const baseNameOf = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

/** Bundle files sit next to the design (the guarded writer cannot create folders), as hidden files so the canvas does not list them. */
export function designShareBundlePaths(designPath: string): { html: string; json: string; log: string } {
  const dir = dirOf(designPath);
  const sep = sepOf(designPath);
  const stem = baseNameOf(designPath).replace(/\.html?$/iu, "");
  return { html: `${dir}${sep}.share-${stem}.html`, json: `${dir}${sep}.share-${stem}.json`, log: `${dir}${sep}.share-log.json` };
}

export function cleanShareAuthor(value: string): string {
  return value.replace(/[\u0000-\u001f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60) || "me";
}

export function isShareAccess(value: unknown): value is DesignShareAccess {
  return value === "view" || value === "comment" || value === "edit";
}

function parseRevisions(value: unknown): DesignShareRevision[] {
  if (!Array.isArray(value)) return [];
  const out: DesignShareRevision[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.at !== "string" || typeof entry.author !== "string" || typeof entry.kind !== "string") continue;
    out.push({ at: entry.at, author: cleanShareAuthor(entry.author), kind: entry.kind.slice(0, 40), ...(typeof entry.sha256 === "string" ? { sha256: entry.sha256 } : {}) });
  }
  return out;
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The revisions in a .share-log.json; unreadable text yields an empty log. */
export function parseShareLog(text: string | null): DesignShareRevision[] {
  return parseRevisions(parseJson(text)?.revisions);
}

export function appendShareRevision(existing: DesignShareRevision[], entry: DesignShareRevision): DesignShareRevision[] {
  return [...existing, { ...entry, author: cleanShareAuthor(entry.author) }].slice(-LOG_CAP);
}

export function serializeShareLog(revisions: DesignShareRevision[]): string {
  return `${JSON.stringify({ version: 1, revisions }, null, 2)}\n`;
}

export function parseShareRecord(text: string | null): DesignShareRecord | null {
  const value = parseJson(text);
  if (!value || !isShareAccess(value.access) || typeof value.createdAt !== "string") return null;
  return {
    version: 1,
    advisory: DESIGN_SHARE_ADVISORY,
    access: value.access,
    author: cleanShareAuthor(typeof value.author === "string" ? value.author : ""),
    createdAt: value.createdAt,
    design: typeof value.design === "string" ? value.design : "",
    revisions: parseRevisions(value.revisions),
  };
}

/** A new record, or the existing one with the access/author updated and the creation time and revision log kept. */
export function buildShareRecord(input: { previous: DesignShareRecord | null; access: DesignShareAccess; author: string; design: string; now: string; sha256: string }): DesignShareRecord {
  const author = cleanShareAuthor(input.author);
  const base = input.previous?.revisions ?? [];
  return {
    version: 1,
    advisory: DESIGN_SHARE_ADVISORY,
    access: input.access,
    author: input.previous?.author ?? author,
    createdAt: input.previous?.createdAt ?? input.now,
    design: input.design,
    revisions: appendShareRevision(base, { at: input.now, author, kind: `share-${input.access}`, sha256: input.sha256 }),
  };
}

export interface DesignShareFilePort {
  readWorkspaceTextFile(request: { workspaceRoot: string; path: string }): Promise<
    { status: "ok"; content: string; version: { sha256: string } } | { status: "missing" | "binary" | "too-large" | "refused"; message: string }
  >;
  writeWorkspaceTextFile(request: { workspaceRoot: string; path: string; content: string; expectedSha256: string }): Promise<{ status: string }>;
  exportWorkspaceTextFile?(request: { workspaceRoot: string; path: string; targetPath: string; expectedSha256: string; expectedTargetSha256: string | null }): Promise<{ status: string; message?: string }>;
}

/** Writes `content` to `target` (new or existing) using only guarded writes: a new file is first seeded by a guarded copy of `seed`. */
async function guardedPut(files: DesignShareFilePort, root: string, seed: { path: string; sha256: string }, target: string, content: string): Promise<string | null> {
  const current = await files.readWorkspaceTextFile({ workspaceRoot: root, path: target });
  let expected: string;
  if (current.status === "ok") expected = current.version.sha256;
  else if (current.status === "missing") {
    if (!files.exportWorkspaceTextFile) return "This workspace's host cannot create bundle files.";
    const copied = await files.exportWorkspaceTextFile({ workspaceRoot: root, path: seed.path, targetPath: target, expectedSha256: seed.sha256, expectedTargetSha256: null });
    if (copied.status !== "exported") return copied.message ?? "The bundle file could not be created.";
    expected = seed.sha256;
  } else return current.message;
  const written = await files.writeWorkspaceTextFile({ workspaceRoot: root, path: target, content, expectedSha256: expected });
  return written.status === "saved" ? null : "The bundle file changed meanwhile; try again.";
}

export type DesignShareResult = { ok: true; paths: { html: string; json: string; log: string }; record: DesignShareRecord } | { ok: false; message: string };

export async function createDesignShareBundle(
  files: DesignShareFilePort,
  input: { workspaceRoot: string; designPath: string; access: DesignShareAccess; author: string; now?: Date },
): Promise<DesignShareResult> {
  const now = (input.now ?? new Date()).toISOString();
  const source = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: input.designPath });
  if (source.status !== "ok") return { ok: false, message: "The design could not be read." };
  const checked = toStandaloneHtml(source.content);
  if (!checked.ok) return { ok: false, message: `Not shared: ${checked.problems[0]}` };
  const paths = designShareBundlePaths(input.designPath);
  const seed = { path: input.designPath, sha256: source.version.sha256 };
  const root = input.workspaceRoot;
  const htmlError = await guardedPut(files, root, seed, paths.html, checked.html);
  if (htmlError) return { ok: false, message: htmlError };
  const previous = await files.readWorkspaceTextFile({ workspaceRoot: root, path: paths.json });
  const record = buildShareRecord({
    previous: previous.status === "ok" ? parseShareRecord(previous.content) : null,
    access: input.access,
    author: input.author,
    design: baseNameOf(input.designPath),
    now,
    sha256: source.version.sha256,
  });
  const jsonError = await guardedPut(files, root, seed, paths.json, `${JSON.stringify(record, null, 2)}\n`);
  if (jsonError) return { ok: false, message: jsonError };
  const logError = await appendDesignRevision(files, { workspaceRoot: root, designPath: input.designPath, author: input.author, kind: `share-${input.access}`, now, sha256: source.version.sha256 });
  if (logError) return { ok: false, message: logError };
  return { ok: true, paths, record };
}

/** Records one revision's author in design/.share-log.json. Returns an error message or null. Never throws. */
export async function appendDesignRevision(
  files: DesignShareFilePort,
  input: { workspaceRoot: string; designPath: string; author: string; kind: string; now?: string; sha256?: string },
): Promise<string | null> {
  try {
    const source = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: input.designPath });
    if (source.status !== "ok") return "The design could not be read.";
    const logPath = designShareBundlePaths(input.designPath).log;
    const existing = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: logPath });
    const revisions = appendShareRevision(existing.status === "ok" ? parseShareLog(existing.content) : [], {
      at: input.now ?? new Date().toISOString(),
      author: input.author,
      kind: input.kind,
      sha256: input.sha256 ?? source.version.sha256,
    });
    return await guardedPut(files, input.workspaceRoot, { path: input.designPath, sha256: source.version.sha256 }, logPath, serializeShareLog(revisions));
  } catch (error) {
    return error instanceof Error ? error.message : "The revision log could not be written.";
  }
}

// Hashes of each design as last seen by the frame and as last written by the app itself, so a change that matches neither is the agent's.
const seenHashes = new Map<string, string>();
const appHashes = new Map<string, string>();
const hashKey = (workspaceRoot: string, designPath: string): string => `${workspaceRoot}\n${designPath}`;

/**
 * Compares the design file's current hash with the last hash the frame saw. A change that is not the last hash the app wrote itself
 * is logged as an agent revision, but only for a design that has a share bundle. The first look only sets the baseline. Never throws.
 * Returns true when an agent revision was logged.
 */
export async function recordAgentRevisionIfChanged(files: DesignShareFilePort | undefined, workspaceRoot: string, designPath: string): Promise<boolean> {
  if (!files) return false;
  try {
    const source = await files.readWorkspaceTextFile({ workspaceRoot, path: designPath });
    if (source.status !== "ok") return false;
    const key = hashKey(workspaceRoot, designPath);
    const sha = source.version.sha256;
    const last = seenHashes.get(key);
    seenHashes.set(key, sha);
    if (last === undefined || last === sha || appHashes.get(key) === sha) return false;
    const record = await files.readWorkspaceTextFile({ workspaceRoot, path: designShareBundlePaths(designPath).json });
    if (record.status !== "ok" || !parseShareRecord(record.content)) return false;
    return (await appendDesignRevision(files, { workspaceRoot, designPath, author: "agent", kind: "agent-edit", sha256: sha })) === null;
  } catch {
    return false;
  }
}

/** After an edit applied through the app: remember the written hash as the app's, and if this design has a share bundle, log the editing author. Fire-and-forget; never throws. */
export async function recordSharedDesignRevision(files: DesignShareFilePort | undefined, workspaceRoot: string, designPath: string, kind: string): Promise<void> {
  if (!files) return;
  try {
    const written = await files.readWorkspaceTextFile({ workspaceRoot, path: designPath });
    if (written.status === "ok") {
      appHashes.set(hashKey(workspaceRoot, designPath), written.version.sha256);
      seenHashes.set(hashKey(workspaceRoot, designPath), written.version.sha256);
    }
    const record = await files.readWorkspaceTextFile({ workspaceRoot, path: designShareBundlePaths(designPath).json });
    if (record.status !== "ok") return;
    const parsed = parseShareRecord(record.content);
    if (parsed) await appendDesignRevision(files, { workspaceRoot, designPath, author: parsed.author, kind });
  } catch {
    // The log is best effort; the edit itself already succeeded.
  }
}

export const DESIGN_IMPORT_ADVISORY = "Imported access metadata is advisory only; the new prototype is an ordinary editable file.";

export type DesignImportResult = { ok: true; path: string; access: DesignShareAccess | null } | { ok: false; message: string };

/** Creates a new prototype (through `createTarget`, which returns its path) from a share bundle's standalone HTML inside the workspace. */
export async function importDesignBundle(
  files: DesignShareFilePort,
  input: { workspaceRoot: string; bundlePath: string; createTarget: () => Promise<string | null> },
): Promise<DesignImportResult> {
  const root = input.workspaceRoot.replace(/[\\/]+$/u, "");
  const inside = input.bundlePath.startsWith(`${root}/`) || input.bundlePath.startsWith(`${root}\\`);
  if (!inside) return { ok: false, message: "Choose a share bundle inside this project (for example in the design folder)." };
  if (!/\.html?$/iu.test(input.bundlePath)) return { ok: false, message: "Choose a share bundle .html file." };
  const bundle = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: input.bundlePath });
  if (bundle.status !== "ok") return { ok: false, message: "The bundle could not be read." };
  const checked = toStandaloneHtml(bundle.content);
  if (!checked.ok) return { ok: false, message: `Not imported: ${checked.problems[0]}` };
  const meta = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: input.bundlePath.replace(/\.html?$/iu, ".json") });
  const access = meta.status === "ok" ? (parseShareRecord(meta.content)?.access ?? null) : null;
  const target = await input.createTarget();
  if (!target) return { ok: false, message: "The new prototype could not be created." };
  const targetPath = /^([\\/]|[A-Za-z]:)/u.test(target) ? target : `${root}${sepOf(input.workspaceRoot)}${target}`;
  const current = await files.readWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: targetPath });
  if (current.status !== "ok") return { ok: false, message: "The new prototype could not be read." };
  const written = await files.writeWorkspaceTextFile({ workspaceRoot: input.workspaceRoot, path: targetPath, content: checked.html, expectedSha256: current.version.sha256 });
  if (written.status !== "saved") return { ok: false, message: "The new prototype changed meanwhile; try again." };
  return { ok: true, path: targetPath, access };
}
