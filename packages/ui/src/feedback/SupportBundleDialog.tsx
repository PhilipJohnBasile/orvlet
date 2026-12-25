/**
 * Support bundle (specs/support-bundle-row-1022.md): the user selects sections, previews every
 * redacted member and the coverage, edits the issue draft and saves a local folder. A saved bundle
 * can be reopened to edit its draft. Orvlet never uploads or submits any of it.
 */
import { useEffect, useMemo, useState } from "react";
import type { AppUsageSnapshot, IPlatformService } from "@orvlet/shared";
import {
  SUPPORT_BUNDLE_EXCLUDE_TERM_MIN_CHARS,
  SUPPORT_BUNDLE_MAX_EXCLUDE_TERMS,
  SUPPORT_BUNDLE_SECTION_IDS,
  type SupportBundleOpenResult,
  type SupportBundlePickedFiles,
  type SupportBundlePreview,
  type SupportBundleSectionId,
} from "@orvlet/shared/support-bundle";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { logger } from "@/logger.js";

export type SupportBundlePlatform = Required<
  Pick<
    IPlatformService,
    "pickSupportBundleFiles" | "previewSupportBundle" | "saveSupportBundle" | "openSupportBundle" | "saveSupportBundleDraft"
  >
>;

export function supportBundlePlatformOf(platform: Partial<IPlatformService>): SupportBundlePlatform | null {
  const { pickSupportBundleFiles, previewSupportBundle, saveSupportBundle, openSupportBundle, saveSupportBundleDraft } = platform;
  if (!pickSupportBundleFiles || !previewSupportBundle || !saveSupportBundle || !openSupportBundle || !saveSupportBundleDraft) {
    return null;
  }
  return { pickSupportBundleFiles, previewSupportBundle, saveSupportBundle, openSupportBundle, saveSupportBundleDraft };
}

const SECTION_LABELS: Record<SupportBundleSectionId, string> = {
  diagnostics: "Diagnostic report",
  logs: "Recent app and agent logs",
  analytics: "Usage summary (aggregate)",
  exports: "Files I exported earlier",
};

/** Splits the exclusion box into distinct words, keeping only ones long enough to be safe. */
export function parseSupportBundleExcludeTerms(text: string): { terms: string[]; tooShort: number } {
  const seen = new Set<string>();
  const terms: string[] = [];
  let tooShort = 0;
  for (const line of text.split(/\r?\n/u)) {
    const term = line.trim();
    if (!term) continue;
    if (term.length < SUPPORT_BUNDLE_EXCLUDE_TERM_MIN_CHARS) {
      tooShort += 1;
      continue;
    }
    const key = term.toLowerCase();
    if (seen.has(key) || terms.length >= SUPPORT_BUNDLE_MAX_EXCLUDE_TERMS) continue;
    seen.add(key);
    terms.push(term.slice(0, 200));
  }
  return { terms, tooShort };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SupportBundleDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platform: SupportBundlePlatform;
  /** The user's feedback text; it starts the draft's "What happened" part. */
  description?: string;
  loadUsageSnapshot?: () => Promise<AppUsageSnapshot>;
}) {
  const { open, onOpenChange, platform, description = "", loadUsageSnapshot } = props;
  const [sections, setSections] = useState<Set<SupportBundleSectionId>>(() => new Set(["diagnostics", "logs"]));
  const [picked, setPicked] = useState<SupportBundlePickedFiles["files"]>([]);
  const [refused, setRefused] = useState<SupportBundlePickedFiles["refused"]>([]);
  const [excludeText, setExcludeText] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<Set<string>>(() => new Set());
  const [preview, setPreview] = useState<SupportBundlePreview | null>(null);
  const [stale, setStale] = useState(true);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [opened, setOpened] = useState<Extract<SupportBundleOpenResult, { status: "opened" }> | null>(null);
  const [openedDraft, setOpenedDraft] = useState("");

  useEffect(() => {
    if (open) return;
    setPreview(null);
    setStale(true);
    setStatus("");
    setOpened(null);
  }, [open]);

  const exclude = useMemo(() => parseSupportBundleExcludeTerms(excludeText), [excludeText]);
  const changed = () => setStale(true);

  const runPreview = async (nextExcludedFiles = excludedFiles) => {
    setBusy(true);
    setStatus("");
    try {
      let usage: AppUsageSnapshot | null = null;
      if (sections.has("analytics") && loadUsageSnapshot) {
        usage = await loadUsageSnapshot().catch((reason: unknown) => {
          logger.warn("[support-bundle] usage statistics unavailable", reason);
          return null;
        });
      }
      const next = await platform.previewSupportBundle({
        sections: SUPPORT_BUNDLE_SECTION_IDS.filter((id) => sections.has(id)),
        excludedFiles: [...nextExcludedFiles],
        excludeTerms: exclude.terms,
        exportFileIds: sections.has("exports") ? picked.map((file) => file.id) : [],
        usage,
        description,
      });
      setPreview(next);
      setDraft(next.issueDraft);
      setStale(false);
    } catch (reason) {
      setStatus(`The preview could not be prepared: ${errorText(reason)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleFile = (name: string, include: boolean) => {
    const next = new Set(excludedFiles);
    if (include) next.delete(name);
    else next.add(name);
    setExcludedFiles(next);
    void runPreview(next);
  };

  const addFiles = async () => {
    try {
      const result = await platform.pickSupportBundleFiles();
      setPicked((current) => [...current, ...result.files]);
      setRefused(result.refused);
      changed();
    } catch (reason) {
      setStatus(`Files could not be added: ${errorText(reason)}`);
    }
  };

  const save = async () => {
    if (!preview || stale) return;
    setBusy(true);
    try {
      const result = await platform.saveSupportBundle({ previewId: preview.previewId, issueDraft: draft });
      if (result.status === "saved") setStatus(`Saved ${result.fileCount} files, the manifest and the issue draft to ${result.directory}. Nothing was sent.`);
      else if (result.status === "error") setStatus(`The bundle could not be saved: ${result.message}`);
    } catch (reason) {
      setStatus(`The bundle could not be saved: ${errorText(reason)}`);
    } finally {
      setBusy(false);
    }
  };

  const openSaved = async () => {
    try {
      const result = await platform.openSupportBundle();
      if (result.status === "opened") {
        setOpened(result);
        setOpenedDraft(result.issueDraft);
        setStatus("");
      } else if (result.status === "error") setStatus(result.message);
    } catch (reason) {
      setStatus(`The bundle could not be opened: ${errorText(reason)}`);
    }
  };

  const saveOpenedDraft = async () => {
    if (!opened) return;
    const result = await platform.saveSupportBundleDraft({ openId: opened.openId, issueDraft: openedDraft }).catch(
      (reason: unknown) => ({ status: "error" as const, message: errorText(reason) }),
    );
    setStatus(result.status === "saved" ? "Draft saved in the bundle folder. Nothing was sent." : `The draft could not be saved: ${result.message}`);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="support-bundle-dialog" className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Support bundle</DialogTitle>
          <DialogDescription>
            Choose what to include, check the redacted preview, then save a folder on this Mac. Orvlet never uploads or submits it;
            you decide whether to attach it anywhere.
          </DialogDescription>
        </DialogHeader>

        {opened ? (
          <div className="flex flex-col gap-2" data-testid="support-bundle-opened">
            <p className="text-ui-sm">
              Saved bundle in {opened.directory}: {opened.manifest.files.length} files, created {opened.manifest.createdAt}. It
              was not submitted and opening it sends nothing.
            </p>
            <Textarea
              aria-label="Saved issue draft"
              data-testid="support-bundle-opened-draft"
              rows={10}
              value={openedDraft}
              onChange={(event) => setOpenedDraft(event.target.value)}
            />
            <div className="flex gap-2">
              <Button data-testid="support-bundle-save-opened-draft" onClick={() => void saveOpenedDraft()}>
                Save draft
              </Button>
              <Button variant="ghost" onClick={() => setOpened(null)}>
                Back
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <fieldset className="flex flex-col gap-1">
              <legend className="text-ui-sm font-medium">Sections</legend>
              {SUPPORT_BUNDLE_SECTION_IDS.map((id) => (
                <label key={id} className="flex items-center gap-2 text-ui-sm">
                  <Checkbox
                    data-testid={`support-bundle-section-${id}`}
                    checked={sections.has(id)}
                    disabled={id === "analytics" && !loadUsageSnapshot}
                    onCheckedChange={(value) => {
                      const next = new Set(sections);
                      if (value === true) next.add(id);
                      else next.delete(id);
                      setSections(next);
                      changed();
                    }}
                  />
                  {SECTION_LABELS[id]}
                </label>
              ))}
            </fieldset>

            {sections.has("exports") ? (
              <div className="flex flex-col gap-1">
                <Button variant="outline" size="sm" className="self-start" data-testid="support-bundle-add-files" onClick={() => void addFiles()}>
                  Add exported files…
                </Button>
                <ul className="text-ui-xs" data-testid="support-bundle-added-files">
                  {picked.map((file) => (
                    <li key={file.id}>
                      {file.name} ({file.bytes} bytes)
                    </li>
                  ))}
                  {refused.map((file) => (
                    <li key={`refused-${file.name}`}>
                      Not added: {file.name}, {file.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <label className="flex flex-col gap-1 text-ui-sm">
              Also hide these words or names (one per line, at least {SUPPORT_BUNDLE_EXCLUDE_TERM_MIN_CHARS} characters)
              <Textarea
                aria-label="Words to hide"
                data-testid="support-bundle-exclude-terms"
                rows={2}
                value={excludeText}
                onChange={(event) => {
                  setExcludeText(event.target.value);
                  changed();
                }}
              />
            </label>
            {exclude.tooShort > 0 ? (
              <p className="text-ui-xs text-foreground-subtle">{exclude.tooShort} entries are too short and are not used.</p>
            ) : null}

            <Button className="self-start" data-testid="support-bundle-preview" disabled={busy || sections.size === 0} onClick={() => void runPreview()}>
              {preview ? "Update preview" : "Preview"}
            </Button>

            {preview ? (
              <div className="flex flex-col gap-2" data-testid="support-bundle-preview-panel">
                {stale ? (
                  <p className="text-ui-xs text-foreground-subtle" data-testid="support-bundle-stale">
                    The selection changed. Update the preview before saving.
                  </p>
                ) : null}
                <ul className="text-ui-xs" data-testid="support-bundle-coverage">
                  {preview.manifest.sections.map((section) => (
                    <li key={section.id} data-section={section.id}>
                      {SECTION_LABELS[section.id]}: {section.selected ? `${section.included} files` : "not selected"}. {section.note}
                    </li>
                  ))}
                </ul>
                <div className="flex flex-col gap-1" data-testid="support-bundle-files">
                  {preview.files.map((file) => (
                    <div key={file.name} className="rounded border border-border p-1" data-file={file.name}>
                      <label className="flex items-center gap-2 text-ui-xs">
                        <Checkbox
                          aria-label={`Include ${file.name}`}
                          data-testid={`support-bundle-file-${file.name}`}
                          checked
                          onCheckedChange={(value) => toggleFile(file.name, value === true)}
                        />
                        {file.name}: {file.bytes} bytes, {file.redactions} values replaced
                      </label>
                      <details>
                        <summary className="text-ui-xs">Show the redacted text</summary>
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs" data-testid="support-bundle-excerpt">
                          {file.excerpt}
                          {file.excerptTruncated ? "\n… (the preview shows the start; the whole redacted file is saved)" : ""}
                        </pre>
                      </details>
                    </div>
                  ))}
                  {preview.manifest.excludedByUser.map((file) => (
                    <label key={file.name} className="flex items-center gap-2 text-ui-xs" data-excluded-file={file.name}>
                      <Checkbox
                        aria-label={`Include ${file.name}`}
                        data-testid={`support-bundle-file-${file.name}`}
                        checked={false}
                        onCheckedChange={(value) => toggleFile(file.name, value === true)}
                      />
                      {file.name}: left out
                    </label>
                  ))}
                  {preview.manifest.skipped.map((file) => (
                    <p key={`skipped-${file.name}`} className="text-ui-xs text-foreground-subtle">
                      Skipped {file.name}: {file.reason}
                    </p>
                  ))}
                </div>
                <label className="flex flex-col gap-1 text-ui-sm">
                  Issue draft (saved as issue-draft.md; edit freely, Orvlet never submits it)
                  <Textarea
                    aria-label="Issue draft"
                    data-testid="support-bundle-draft"
                    rows={10}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                  />
                </label>
              </div>
            ) : null}
          </div>
        )}

        {status ? (
          <p className="text-ui-sm" role="status" data-testid="support-bundle-status">
            {status}
          </p>
        ) : null}

        <DialogFooter>
          {!opened ? (
            <Button variant="ghost" data-testid="support-bundle-open-saved" onClick={() => void openSaved()}>
              Open saved bundle…
            </Button>
          ) : null}
          {!opened ? (
            <Button data-testid="support-bundle-save" disabled={busy || !preview || stale} onClick={() => void save()}>
              Save bundle…
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
