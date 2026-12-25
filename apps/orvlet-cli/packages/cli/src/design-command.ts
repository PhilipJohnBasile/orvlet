// `orvlet design` (specs/design-round-trip-row-1528.md, "Product surface"): export a working HTML/SVG
// UI file to a local editable design document, turn the user's edits of that document into a
// reviewed design revision, and apply an accepted revision back to exactly the mapped source.
// Local files only: no network, no account, no agent runtime. Writes are atomic (temp + rename) and
// never overwrite an existing document or revision file unless --overwrite is given.
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  applyDesignRevision,
  createDesignRevision,
  DesignRoundTripError,
  diffDesignDocuments,
  exportDesignDocument,
  parseDesignDocument,
  parseDesignRevision,
  previewSourceChange,
  reviewDesignRevision,
  type DesignDocument,
  type DesignRevision,
} from "@orvlet/shared/design-round-trip";

const USAGE = `Usage:
  orvlet design export <source.html|svg> [--out <file.design.json>] [--overwrite] [--json]
  orvlet design revise <file.design.json> [--out <file.revision.json>] [--overwrite] [--json]
  orvlet design review <file.revision.json> [--json]
  orvlet design apply <file.revision.json> [--json]

export writes an editable design document: one element per source element with an id, holding its
text and inline style, mapped to its source location. Edit the text and style values in that file.
revise compares your edited document with the current source and writes a design revision; it
prints the review. review shows a revision's changes and the source lines it would change, writing
nothing. apply writes exactly those changes to the source and refuses when the source changed since
the export.
`;

const MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface DesignCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  cwd: string;
}

class DesignCommandError extends Error {}

async function readBounded(path: string, label: string): Promise<string> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new DesignCommandError(`${label} ${path} does not exist.`);
  }
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new DesignCommandError(`${label} ${path} must be a regular file of at most 4 MiB.`);
  return await readFile(path, "utf8");
}

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readBounded(path, label)) as unknown;
  } catch (error) {
    if (error instanceof DesignCommandError) throw error;
    throw new DesignCommandError(`${label} ${path} is not valid JSON.`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Atomic write: a temporary file in the same folder, then rename. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, text, "utf8");
  await rename(temp, path);
}

async function writeNew(path: string, text: string, overwrite: boolean): Promise<void> {
  if (!overwrite && (await exists(path))) throw new DesignCommandError(`${path} already exists; pass --overwrite to replace it.`);
  await writeAtomic(path, text);
}

/** Source paths in documents are relative to the document's folder, with forward slashes. */
function storedSourcePath(documentPath: string, sourcePath: string): string {
  return relative(dirname(documentPath), sourcePath).split(sep).join("/");
}

function resolveStoredSource(documentPath: string, stored: string): string {
  return isAbsolute(stored) ? stored : resolve(dirname(documentPath), stored);
}

function withoutExtension(path: string): string {
  const extension = extname(path);
  return extension ? path.slice(0, -extension.length) : path;
}

function formatReview(revision: DesignRevision, document: DesignDocument, source: string, applied: string): string {
  const lines = [`Design revision for ${revision.sourcePath} (base ${revision.baseSha256.slice(0, 12)}):`];
  for (const line of reviewDesignRevision(document, revision)) {
    const label = line.kind === "text" ? "text" : `style ${line.property}`;
    lines.push(`  #${line.elementId} ${label}: ${JSON.stringify(line.before)} -> ${JSON.stringify(line.after)}`);
  }
  lines.push("Source lines this revision changes:");
  for (const line of previewSourceChange(source, applied)) lines.push(`  ${line}`);
  return `${lines.join("\n")}\n`;
}

async function loadRevisionContext(revisionPath: string) {
  const revision = parseDesignRevision(await readJson(revisionPath, "The revision"));
  const sourcePath = resolveStoredSource(revisionPath, revision.sourcePath);
  const source = await readBounded(sourcePath, "The source");
  const document = exportDesignDocument(revision.sourcePath, source);
  // applyDesignRevision refuses a stale base before producing anything.
  const applied = applyDesignRevision(source, revision);
  return { revision, sourcePath, source, document, applied };
}

export async function runDesignCommand(context: DesignCommandContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        out: { type: "string" },
        overwrite: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [sub, target, ...extra] = positionals;
  if (values.help || !sub) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : 1;
  }
  if (!target || extra.length > 0) {
    context.stderr.write(USAGE);
    return 1;
  }
  const path = resolve(context.cwd, target);
  const out = (value: unknown, text: string) => context.stdout.write(values.json ? `${JSON.stringify(value, null, 2)}\n` : text);
  try {
    if (sub === "export") {
      const documentPath = values.out ? resolve(context.cwd, values.out) : `${withoutExtension(path)}.design.json`;
      const source = await readBounded(path, "The source");
      const document = exportDesignDocument(storedSourcePath(documentPath, path), source);
      if (document.elements.length === 0) throw new DesignCommandError(`${target} has no elements with an id; give the elements you want to edit an id first.`);
      await writeNew(documentPath, `${JSON.stringify(document, null, 2)}\n`, values.overwrite);
      out(
        { documentPath, sourcePath: path, sourceSha256: document.sourceSha256, elements: document.elements.map((element) => element.id) },
        `Exported ${document.elements.length} design element(s) from ${target} to ${documentPath}.\nEdit their text and style values, then run: orvlet design revise ${relative(context.cwd, documentPath) || documentPath}\n`,
      );
      return 0;
    }
    if (sub === "revise") {
      const edited = parseDesignDocument(await readJson(path, "The design document"));
      const sourcePath = resolveStoredSource(path, edited.sourcePath);
      const source = await readBounded(sourcePath, "The source");
      const base = exportDesignDocument(edited.sourcePath, source);
      const changes = diffDesignDocuments(base, edited);
      if (changes.length === 0) throw new DesignCommandError("The design document has no edits; nothing to revise.");
      const revisionPath = values.out
        ? resolve(context.cwd, values.out)
        : `${path.endsWith(".design.json") ? path.slice(0, -".design.json".length) : withoutExtension(path)}.revision.json`;
      const revision = createDesignRevision(base, changes);
      const stored: DesignRevision = { ...revision, sourcePath: storedSourcePath(revisionPath, sourcePath) };
      const applied = applyDesignRevision(source, revision);
      await writeNew(revisionPath, `${JSON.stringify(stored, null, 2)}\n`, values.overwrite);
      out(
        { revisionPath, sourcePath, baseSha256: revision.baseSha256, review: reviewDesignRevision(base, revision), preview: previewSourceChange(source, applied.source) },
        `${formatReview(revision, base, source, applied.source)}Wrote ${revisionPath}. Apply it with: orvlet design apply ${relative(context.cwd, revisionPath) || revisionPath}\n`,
      );
      return 0;
    }
    if (sub === "review") {
      const { revision, sourcePath, source, document, applied } = await loadRevisionContext(path);
      out(
        { sourcePath, baseSha256: revision.baseSha256, review: reviewDesignRevision(document, revision), preview: previewSourceChange(source, applied.source) },
        formatReview(revision, document, source, applied.source),
      );
      return 0;
    }
    if (sub === "apply") {
      const { sourcePath, source, applied } = await loadRevisionContext(path);
      // Re-check right before writing: refuse when the source changed after it was read.
      if ((await readBounded(sourcePath, "The source")) !== source) throw new DesignCommandError("The source changed while the revision was applied; nothing was written.");
      await writeAtomic(sourcePath, applied.source);
      out(
        { sourcePath, applied: applied.applied, sha256: applied.sha256 },
        `Applied ${applied.applied.map((id) => `#${id}`).join(", ")} to ${sourcePath} (SHA-256 ${applied.sha256.slice(0, 12)}).\n`,
      );
      return 0;
    }
    context.stderr.write(`Unknown design command "${sub}".\n${USAGE}`);
    return 1;
  } catch (error) {
    if (error instanceof DesignRoundTripError || error instanceof DesignCommandError) {
      context.stderr.write(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
