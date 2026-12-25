// Main-side owner of the local support bundle flow (specs/support-bundle-row-1022.md). It reads only
// the sources the user selected, keeps the last previews in memory so Save writes exactly what was
// previewed, and writes only inside a new folder under the directory the user chose. It has no
// network access and never submits anything; the issue draft stays an editable local file.
import { randomUUID } from "node:crypto";
import { open, readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  SUPPORT_BUNDLE_MAX_EXPORT_FILES,
  supportBundleDraftSaveRequestSchema,
  supportBundleManifestSchema,
  supportBundlePreviewRequestSchema,
  supportBundleSaveRequestSchema,
  type SupportBundleDraftSaveResult,
  type SupportBundleOpenResult,
  type SupportBundlePickedFiles,
  type SupportBundlePreview,
  type SupportBundleSaveResult,
  type SupportBundleTriageExport,
} from "@orvlet/shared/support-bundle";
import {
  buildSupportBundle,
  formatSupportBundleUsage,
  redactSupportBundleDraft,
  saveSupportBundle,
  toSupportBundlePreview,
  type SupportBundle,
  type SupportBundleSkippedSource,
  type SupportBundleSource,
} from "./supportBundle.js";

/** Each log file keeps at most its last 1 MiB in the bundle. */
export const SUPPORT_BUNDLE_LOG_TAIL_BYTES = 1024 * 1024;
export const SUPPORT_BUNDLE_LOG_LOOKBACK_DAYS = 3;
/** An added export larger than this is refused when it is picked. */
export const SUPPORT_BUNDLE_EXPORT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_PREVIEWS = 4;
const MAX_LOG_FILES_PER_DIR = 48;
const DRAFT_MAX_BYTES = 256 * 1024;
const MANIFEST_MAX_BYTES = 1024 * 1024;

export interface SupportBundleSessionPorts {
  homeDir: string;
  /** This Mac's host name; it is replaced in every member. */
  hostName?: string;
  /** Directories whose recent `.log`/`.jsonl`/`.txt` files make up the logs section. */
  logDirs: () => readonly { dir: string; label: string }[];
  readDiagnosticReport: () => Promise<string>;
  readAbout: () => string;
  /** Native choosers; `null` means the user canceled. */
  chooseFiles: () => Promise<readonly string[] | null>;
  chooseDirectory: (purpose: "save" | "open") => Promise<string | null>;
  now?: () => Date;
  logger?: { warn: (message: string, detail?: unknown) => void; info: (message: string, detail?: unknown) => void };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function looksBinary(sample: Buffer): boolean {
  if (sample.length === 0) return false;
  let nulls = 0;
  for (const byte of sample) if (byte === 0) nulls += 1;
  return nulls > 0;
}

async function readTextTail(path: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | { binary: true }> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    if (looksBinary(buffer.subarray(0, Math.min(length, 8192)))) return { binary: true };
    let text = buffer.toString("utf8");
    // Drop a partial first line when the read started mid-file.
    if (size > length) text = text.slice(text.indexOf("\n") + 1);
    return { text, truncated: size > length };
  } finally {
    await handle.close();
  }
}

function timestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export class SupportBundleSession {
  private readonly previews = new Map<string, { bundle: SupportBundle; excludeTerms: readonly string[] }>();
  private readonly pickedFiles = new Map<string, { path: string; name: string }>();
  private readonly openedBundles = new Map<string, string>();

  constructor(private readonly ports: SupportBundleSessionPorts) {}

  private now(): Date {
    return this.ports.now?.() ?? new Date();
  }

  async pickFiles(): Promise<SupportBundlePickedFiles> {
    const paths = (await this.ports.chooseFiles()) ?? [];
    const files: SupportBundlePickedFiles["files"] = [];
    const refused: SupportBundlePickedFiles["refused"] = [];
    for (const path of paths) {
      const name = basename(path);
      if (files.length >= SUPPORT_BUNDLE_MAX_EXPORT_FILES) {
        refused.push({ name, reason: `at most ${SUPPORT_BUNDLE_MAX_EXPORT_FILES} files can be added` });
        continue;
      }
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) {
        refused.push({ name, reason: "not a readable file" });
        continue;
      }
      if (info.size > SUPPORT_BUNDLE_EXPORT_MAX_BYTES) {
        refused.push({ name, reason: "larger than 2 MiB" });
        continue;
      }
      const id = randomUUID();
      this.pickedFiles.set(id, { path, name });
      files.push({ id, name, bytes: info.size });
    }
    return { files, refused };
  }

  private async collectLogs(sources: SupportBundleSource[], unreadable: SupportBundleSkippedSource[]): Promise<void> {
    const cutoff = this.now().getTime() - SUPPORT_BUNDLE_LOG_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    for (const { dir, label } of this.ports.logDirs()) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      const candidates: { name: string; path: string; mtimeMs: number }[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(?:log|jsonl|txt)(?:\.\d+)?$/iu.test(entry.name)) continue;
        const path = join(dir, entry.name);
        const info = await stat(path).catch(() => null);
        if (info?.isFile() && info.mtimeMs >= cutoff) candidates.push({ name: entry.name, path, mtimeMs: info.mtimeMs });
      }
      candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));
      for (const candidate of candidates.slice(0, MAX_LOG_FILES_PER_DIR)) {
        const name = `${label}-${candidate.name}`;
        try {
          const read = await readTextTail(candidate.path, SUPPORT_BUNDLE_LOG_TAIL_BYTES);
          if ("binary" in read) {
            unreadable.push({ section: "logs", name, reason: "not a text file" });
            continue;
          }
          sources.push({
            section: "logs",
            name,
            text: read.text,
            ...(read.truncated ? { note: "cut to the last 1 MiB" } : {}),
          });
        } catch (error) {
          unreadable.push({ section: "logs", name, reason: `could not be read: ${message(error)}` });
        }
      }
      for (const extra of candidates.slice(MAX_LOG_FILES_PER_DIR)) {
        unreadable.push({ section: "logs", name: `${label}-${extra.name}`, reason: "older than the newest 48 files" });
      }
    }
  }

  async preview(rawRequest: unknown): Promise<SupportBundlePreview> {
    const request = supportBundlePreviewRequestSchema.parse(rawRequest);
    const sections = new Set(request.sections);
    const sources: SupportBundleSource[] = [];
    const unreadable: SupportBundleSkippedSource[] = [];
    if (sections.has("diagnostics")) {
      try {
        sources.push({ section: "diagnostics", name: "diagnostic-report.txt", text: await this.ports.readDiagnosticReport() });
      } catch (error) {
        unreadable.push({ section: "diagnostics", name: "diagnostic-report.txt", reason: `could not be created: ${message(error)}` });
      }
    }
    if (sections.has("logs")) await this.collectLogs(sources, unreadable);
    if (sections.has("analytics")) {
      if (request.usage) sources.push({ section: "analytics", name: "usage-summary.json", text: formatSupportBundleUsage(request.usage) });
      else unreadable.push({ section: "analytics", name: "usage-summary.json", reason: "local usage statistics were not available" });
    }
    if (sections.has("exports")) {
      for (const id of request.exportFileIds) {
        const picked = this.pickedFiles.get(id);
        if (!picked) {
          unreadable.push({ section: "exports", name: "unknown", reason: "the added file is no longer known; add it again" });
          continue;
        }
        try {
          const read = await readTextTail(picked.path, SUPPORT_BUNDLE_EXPORT_MAX_BYTES);
          if ("binary" in read) unreadable.push({ section: "exports", name: picked.name, reason: "not a text file" });
          else if (read.truncated) unreadable.push({ section: "exports", name: picked.name, reason: "larger than 2 MiB" });
          else sources.push({ section: "exports", name: picked.name, text: read.text });
        } catch (error) {
          unreadable.push({ section: "exports", name: picked.name, reason: `could not be read: ${message(error)}` });
        }
      }
    }
    const bundle = buildSupportBundle({
      sections: request.sections,
      sources,
      unreadable,
      excludedFiles: request.excludedFiles,
      excludeTerms: request.excludeTerms,
      about: this.ports.readAbout(),
      description: request.description,
      homeDir: this.ports.homeDir,
      ...(this.ports.hostName ? { hostName: this.ports.hostName } : {}),
      now: this.now(),
    });
    const previewId = randomUUID();
    this.previews.set(previewId, { bundle, excludeTerms: request.excludeTerms });
    while (this.previews.size > MAX_CACHED_PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
    return toSupportBundlePreview(previewId, bundle);
  }

  async save(rawRequest: unknown): Promise<SupportBundleSaveResult> {
    const request = supportBundleSaveRequestSchema.parse(rawRequest);
    const cached = this.previews.get(request.previewId);
    if (!cached) return { status: "error", message: "This preview is no longer available. Preview the bundle again." };
    const parent = await this.ports.chooseDirectory("save");
    if (!parent) return { status: "canceled" };
    const directory = join(parent, `orvlet-support-bundle-${timestamp(this.now())}`);
    try {
      const draft = redactSupportBundleDraft(request.issueDraft, {
        excludeTerms: cached.excludeTerms,
        homeDir: this.ports.homeDir,
        ...(this.ports.hostName ? { hostName: this.ports.hostName } : {}),
      });
      await saveSupportBundle(directory, cached.bundle, draft);
      this.ports.logger?.info("[support-bundle] saved a local bundle", { files: cached.bundle.files.length });
      return { status: "saved", directory, fileCount: cached.bundle.files.length };
    } catch (error) {
      this.ports.logger?.warn("[support-bundle] saving failed", { error: message(error) });
      return { status: "error", message: message(error) };
    }
  }

  /**
   * Row 3170: a fresh redacted bundle for guided triage, written under the caller's own temporary
   * root without a folder picker. Returns the folder plus the data root and app version so the
   * playbook can name the exact places the agent may read.
   */
  async exportForTriage(input: { root: string; dataRoot: string; appVersion: string }): Promise<SupportBundleTriageExport> {
    try {
      const preview = await this.preview({
        sections: ["diagnostics", "logs"],
        excludedFiles: [],
        excludeTerms: [],
        exportFileIds: [],
        usage: null,
        description: "Guided triage: the user opened Triage a problem and the app exported this bundle locally. Nothing was submitted.",
      });
      const cached = this.previews.get(preview.previewId);
      if (!cached) return { status: "error", message: "The support bundle could not be prepared." };
      const directory = join(input.root, `orvlet-triage-${timestamp(this.now())}`);
      await saveSupportBundle(directory, cached.bundle);
      this.ports.logger?.info("[support-bundle] exported a triage bundle", { files: cached.bundle.files.length });
      return { status: "saved", directory, dataRoot: input.dataRoot, appVersion: input.appVersion };
    } catch (error) {
      this.ports.logger?.warn("[support-bundle] triage export failed", { error: message(error) });
      return { status: "error", message: message(error) };
    }
  }

  async openSaved(): Promise<SupportBundleOpenResult> {
    const directory = await this.ports.chooseDirectory("open");
    if (!directory) return { status: "canceled" };
    try {
      const manifestInfo = await stat(join(directory, "manifest.json"));
      if (manifestInfo.size > MANIFEST_MAX_BYTES) throw new Error("manifest.json is too large to be a support bundle manifest.");
      const manifest = supportBundleManifestSchema.parse(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")));
      const draftInfo = await stat(join(directory, "issue-draft.md"));
      if (draftInfo.size > DRAFT_MAX_BYTES) throw new Error("issue-draft.md is too large.");
      const issueDraft = await readFile(join(directory, "issue-draft.md"), "utf8");
      const openId = randomUUID();
      this.openedBundles.set(openId, directory);
      return { status: "opened", openId, directory, manifest, issueDraft };
    } catch (error) {
      return { status: "error", message: `This folder is not a saved support bundle: ${message(error)}` };
    }
  }

  async saveDraft(rawRequest: unknown): Promise<SupportBundleDraftSaveResult> {
    const request = supportBundleDraftSaveRequestSchema.parse(rawRequest);
    const directory = this.openedBundles.get(request.openId);
    if (!directory) return { status: "error", message: "Open the bundle again before saving its draft." };
    try {
      const draft = redactSupportBundleDraft(request.issueDraft, {
        excludeTerms: [],
        homeDir: this.ports.homeDir,
        ...(this.ports.hostName ? { hostName: this.ports.hostName } : {}),
      });
      await mkdir(directory, { recursive: true });
      // Only the editable draft is replaced; the manifest and the redacted files are never rewritten.
      await writeFile(join(directory, "issue-draft.md"), draft, { mode: 0o600 });
      return { status: "saved" };
    } catch (error) {
      return { status: "error", message: message(error) };
    }
  }
}
