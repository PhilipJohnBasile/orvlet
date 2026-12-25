// Local support bundle composition (specs/support-bundle-row-1022.md). Pure over sources Main has
// already read; the caller owns dialogs and file access. Never uploads or submits anything.
import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppUsageSnapshot } from "@orvlet/shared";
import {
  SUPPORT_BUNDLE_PREVIEW_EXCERPT_CHARS,
  SUPPORT_BUNDLE_SECTION_IDS,
  type SupportBundleManifestV2,
  type SupportBundlePreview,
  type SupportBundleSectionId,
} from "@orvlet/shared/support-bundle";
import { sanitizeSensitiveLogContent } from "./exportLogs.js";

export const SUPPORT_BUNDLE_MAX_FILES = 64;
export const SUPPORT_BUNDLE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SUPPORT_BUNDLE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export const PRIVATE_TEXT_PLACEHOLDER = "[private text removed]";
export const EXCLUDED_TERM_PLACEHOLDER = "[excluded]";
export const HOST_NAME_PLACEHOLDER = "[this Mac]";
const SECRET_PLACEHOLDER = "***REDACTED***";

/** What each section holds; written into the manifest so coverage is explicit. */
export const SUPPORT_BUNDLE_SECTION_NOTES: Record<SupportBundleSectionId, string> = {
  diagnostics:
    "System details (versions, GPU status, displays, process memory) and the last 200 lines of today's main log.",
  logs:
    "Main and agent log files changed in the last 3 days; each file keeps at most its last 1 MiB. Model input/output records, settings, credentials and task history are never included.",
  analytics:
    "Aggregate local usage for the last 30 days: totals and per-model and per-tool counts. Task titles, project folders and message text are left out.",
  exports: "Files you added yourself, such as an OTLP trace or usage export saved earlier.",
};

export interface SupportBundleSource {
  section: SupportBundleSectionId;
  /** File name inside its section folder. */
  name: string;
  text: string;
  note?: string;
}

export interface SupportBundleSkippedSource {
  section: SupportBundleSectionId;
  name: string;
  reason: string;
}

export interface SupportBundle {
  manifest: SupportBundleManifestV2;
  issueDraft: string;
  /** `name` is `<section>/<file>`; the saved path is `files/<section>/<file>`. */
  files: { name: string; section: SupportBundleSectionId; text: string; redactions: number }[];
}

function safeName(name: string): string {
  const base = name.split(/[\\/]/u).filter((part) => part && part !== "." && part !== "..").join("_");
  return base.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/^\.+/u, "_").slice(0, 120) || "file";
}

const PRIVATE_KEYS =
  "content|text|prompt|prompts|message|messages|input|output|query|title|body|transcript|instructions|arguments|completion|response|reasoning|summary|description|delta|note|notes|userMessage|user_message|selection|clipboard";
const PRIVATE_JSON_VALUE = new RegExp(`"(${PRIVATE_KEYS})"(\\s*:\\s*)"((?:[^"\\\\]|\\\\.)+)"`, "giu");
const PRIVATE_ESCAPED_JSON_VALUE = new RegExp(
  `\\\\"(${PRIVATE_KEYS})\\\\"(\\s*:\\s*)\\\\"((?:[^\\\\]|\\\\(?!"))+)\\\\"`,
  "giu",
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * One redaction pass: secrets, private JSON text values, the user's exclusion words, this Mac's host
 * name and the home folder.
 */
export function createSupportBundleRedactor(options: {
  excludeTerms: readonly string[];
  homeDir: string;
  hostName?: string;
}) {
  const host = options.hostName?.trim() ?? "";
  const hostNames = [...new Set([host, host.replace(/\.local$/iu, "")])].filter((name) => name.length >= 3);
  const hostPatterns = hostNames
    .sort((left, right) => right.length - left.length)
    .map((name) => new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(name)}(?![A-Za-z0-9-])`, "giu"));
  const terms = [...new Set(options.excludeTerms.map((term) => term.trim()).filter((term) => term.length >= 3))]
    .sort((left, right) => right.length - left.length)
    .map((term) => new RegExp(escapeRegExp(term), "giu"));
  const home = options.homeDir.replace(/[\\/]+$/u, "");
  const homePattern = home.length > 1 ? new RegExp(`${escapeRegExp(home)}(?=$|[\\\\/\\s"'):,])`, "gu") : null;
  return (raw: string): { text: string; redactions: number } => {
    let count = 0;
    const secretsBefore = raw.split(SECRET_PLACEHOLDER).length;
    let text = sanitizeSensitiveLogContent(raw);
    count += Math.max(0, text.split(SECRET_PLACEHOLDER).length - secretsBefore);
    text = text
      .replace(PRIVATE_JSON_VALUE, (_m, key: string, sep: string) => {
        count += 1;
        return `"${key}"${sep}"${PRIVATE_TEXT_PLACEHOLDER}"`;
      })
      .replace(PRIVATE_ESCAPED_JSON_VALUE, (_m, key: string, sep: string) => {
        count += 1;
        return `\\"${key}\\"${sep}\\"${PRIVATE_TEXT_PLACEHOLDER}\\"`;
      });
    for (const term of terms) {
      text = text.replace(term, () => {
        count += 1;
        return EXCLUDED_TERM_PLACEHOLDER;
      });
    }
    for (const pattern of hostPatterns) {
      text = text.replace(pattern, () => {
        count += 1;
        return HOST_NAME_PLACEHOLDER;
      });
    }
    if (homePattern) {
      text = text.replace(homePattern, () => {
        count += 1;
        return "~";
      });
    }
    return { text, redactions: count };
  };
}

/** Aggregate usage only: no task titles, project folders, session ids or message text. */
export function formatSupportBundleUsage(snapshot: AppUsageSnapshot): string {
  return `${JSON.stringify(
    {
      range: snapshot.range,
      generatedAt: new Date(snapshot.generatedAt).toISOString(),
      source: snapshot.source,
      summary: snapshot.summary,
      models: snapshot.models.map((model) => ({
        modelId: model.modelId,
        requestCount: model.requestCount,
        totalTokens: model.totalTokens,
        inputTokens: model.inputTokens,
        outputTokens: model.outputTokens,
      })),
      tools: snapshot.tools.map((tool) => ({
        toolName: tool.toolName,
        callCount: tool.callCount,
        errorCount: tool.errorCount,
        avgDurationMs: tool.avgDurationMs,
      })),
      omitted: ["topTasks", "projects", "heatmap", "dailyModelUsage"],
    },
    null,
    2,
  )}\n`;
}

export function buildSupportBundle(input: {
  sections: readonly SupportBundleSectionId[];
  sources: readonly SupportBundleSource[];
  /** Sources that could not be read (unreadable, binary, missing). */
  unreadable?: readonly SupportBundleSkippedSource[];
  excludedFiles?: readonly string[];
  excludeTerms?: readonly string[];
  about: string;
  description?: string;
  homeDir: string;
  hostName?: string;
  now?: Date;
}): SupportBundle {
  const redact = createSupportBundleRedactor({
    excludeTerms: input.excludeTerms ?? [],
    homeDir: input.homeDir,
    ...(input.hostName ? { hostName: input.hostName } : {}),
  });
  const selected = new Set(input.sections);
  const excluded = new Set(input.excludedFiles ?? []);
  const files: SupportBundle["files"] = [];
  const manifestFiles: SupportBundleManifestV2["files"] = [];
  const skipped: SupportBundleManifestV2["skipped"] = (input.unreadable ?? [])
    .filter((entry) => selected.has(entry.section))
    .map((entry) => ({ name: `${entry.section}/${safeName(entry.name)}`, section: entry.section, reason: entry.reason }));
  const excludedByUser: SupportBundleManifestV2["excludedByUser"] = [];
  const used = new Set<string>();
  let total = 0;
  for (const source of input.sources) {
    if (!selected.has(source.section)) continue;
    const base = safeName(source.name);
    let name = `${source.section}/${base}`;
    for (let n = 2; used.has(name); n += 1) name = `${source.section}/${base}-${n}`;
    used.add(name);
    if (excluded.has(name)) {
      excludedByUser.push({ name, section: source.section });
      continue;
    }
    if (files.length >= SUPPORT_BUNDLE_MAX_FILES) {
      skipped.push({ name, section: source.section, reason: `more than ${SUPPORT_BUNDLE_MAX_FILES} files` });
      continue;
    }
    const { text, redactions } = redact(source.text);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > SUPPORT_BUNDLE_MAX_FILE_BYTES) {
      skipped.push({ name, section: source.section, reason: "larger than 2 MiB after redaction" });
      continue;
    }
    if (total + bytes > SUPPORT_BUNDLE_MAX_TOTAL_BYTES) {
      skipped.push({ name, section: source.section, reason: "bundle would exceed 8 MiB" });
      continue;
    }
    total += bytes;
    files.push({ name, section: source.section, text, redactions });
    manifestFiles.push({
      name,
      section: source.section,
      bytes,
      sha256: createHash("sha256").update(text).digest("hex"),
      redactions,
      ...(source.note ? { note: source.note } : {}),
    });
  }
  const manifest: SupportBundleManifestV2 = {
    schemaVersion: 2,
    createdAt: (input.now ?? new Date()).toISOString(),
    submitted: false,
    // The host name line is dropped; any other mention is replaced by the redactor.
    about: redact(input.about.split(/\r?\n/u).filter((line) => !/^Hostname:/iu.test(line)).join("\n")).text,
    sections: SUPPORT_BUNDLE_SECTION_IDS.map((id) => ({
      id,
      selected: selected.has(id),
      included: manifestFiles.filter((file) => file.section === id).length,
      note: SUPPORT_BUNDLE_SECTION_NOTES[id],
    })),
    files: manifestFiles,
    skipped,
    excludedByUser,
    excludeTermCount: new Set((input.excludeTerms ?? []).map((term) => term.trim().toLowerCase())).size,
    issueDraft: { name: "issue-draft.md", editable: true },
  };
  const description = redact(input.description?.trim() ?? "").text;
  const issueDraft = [
    "## What happened",
    "",
    description || "<!-- Describe the problem. Edit this draft freely; Orvlet never submits it. -->",
    "",
    "## Environment",
    "",
    "```",
    manifest.about,
    "```",
    "",
    "## Attached files (redacted copies, saved locally)",
    "",
    ...manifestFiles.map((f) => `- ${f.name} (${f.bytes} bytes, sha256 ${f.sha256.slice(0, 12)}, ${f.redactions} redactions)`),
    ...skipped.map((s) => `- skipped ${s.name}: ${s.reason}`),
    ...excludedByUser.map((s) => `- left out by you: ${s.name}`),
    "",
  ].join("\n");
  return { manifest, issueDraft, files };
}

/** The renderer's view of a bundle: the manifest, the draft and a bounded excerpt of every member. */
export function toSupportBundlePreview(previewId: string, bundle: SupportBundle): SupportBundlePreview {
  return {
    previewId,
    manifest: bundle.manifest,
    issueDraft: bundle.issueDraft,
    files: bundle.files.map((file) => ({
      name: file.name,
      section: file.section,
      bytes: Buffer.byteLength(file.text, "utf8"),
      redactions: file.redactions,
      excerpt: file.text.slice(0, SUPPORT_BUNDLE_PREVIEW_EXCERPT_CHARS),
      excerptTruncated: file.text.length > SUPPORT_BUNDLE_PREVIEW_EXCERPT_CHARS,
    })),
  };
}

/** Applies the same redaction to an edited issue draft before it is written. */
export function redactSupportBundleDraft(
  draft: string,
  options: { excludeTerms: readonly string[]; homeDir: string; hostName?: string },
): string {
  return createSupportBundleRedactor(options)(draft).text;
}

async function assertNewOrEmptyDirectory(dir: string): Promise<void> {
  try {
    if ((await readdir(dir)).length > 0) throw new Error("The bundle folder must be new or empty.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Writes `manifest.json`, `issue-draft.md` and `files/<section>/<name>`; never overwrites. */
export async function saveSupportBundle(dir: string, bundle: SupportBundle, issueDraft = bundle.issueDraft): Promise<void> {
  await assertNewOrEmptyDirectory(dir);
  await mkdir(join(dir, "files"), { recursive: true });
  for (const file of bundle.files) {
    const [section, name] = file.name.split("/") as [string, string];
    await mkdir(join(dir, "files", section), { recursive: true });
    await writeFile(join(dir, "files", section, name), file.text, { flag: "wx", mode: 0o600 });
  }
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(bundle.manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await writeFile(join(dir, "issue-draft.md"), issueDraft, { flag: "wx", mode: 0o600 });
}
