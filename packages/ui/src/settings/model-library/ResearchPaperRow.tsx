/**
 * One research paper row with its detail, notes and links (specs/model-lab-research-library.md).
 * Opening reads Main's local record only; link choices come from Main's current local records.
 */
import { useState } from "react";
import { ExternalLinkIcon, FolderOpenIcon } from "lucide-react";
import type {
  OrvletEngineModel,
  PaperLinkTargetKind,
  ResearchLibraryRequest,
  ResearchLibraryResult,
  ResearchPaper,
  ResearchPaperDetail,
  TrainingRequest,
  TrainingResult,
} from "@orvlet/shared";
import { paperEvaluationLinkLabel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";

interface LinkChoice {
  kind: PaperLinkTargetKind;
  id: string;
  label: string;
}

const SOURCE_LABELS: Record<ResearchPaper["sourceKind"], string> = {
  arxiv: "arXiv",
  huggingface: "Hugging Face papers",
  url: "URL",
  "local-file": "Local PDF",
};

function licenseLine(paper: ResearchPaper): string | undefined {
  if (paper.fetchedLicense && paper.enteredLicense)
    return `${paper.fetchedLicense} (as fetched) · ${paper.enteredLicense} (as entered)`;
  if (paper.fetchedLicense) return `${paper.fetchedLicense} (as fetched)`;
  if (paper.enteredLicense) return `${paper.enteredLicense} (as entered)`;
  return undefined;
}

export function ResearchPaperRow({
  paper,
  excerpt,
  models,
  research,
  call,
  run,
  busy,
  openExternal,
  onReveal,
  onChanged,
  onNotice,
}: {
  paper: ResearchPaper;
  excerpt?: string;
  models: readonly OrvletEngineModel[];
  research: (request: ResearchLibraryRequest) => Promise<ResearchLibraryResult>;
  call: (request: TrainingRequest) => Promise<TrainingResult>;
  run: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  openExternal: (url: string) => Promise<unknown>;
  onReveal: (path: string) => void;
  onChanged: () => Promise<void>;
  onNotice: (message: string) => void;
}) {
  const confirm = useConfirmDialog();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<ResearchPaperDetail | undefined>(undefined);
  const [detailNotes, setDetailNotes] = useState("");
  const [detailLicense, setDetailLicense] = useState("");
  const [linkChoices, setLinkChoices] = useState<readonly LinkChoice[]>([]);
  const [linkChoice, setLinkChoice] = useState("");

  const toggle = () =>
    run(async () => {
      if (open) {
        setOpen(false);
        setDetail(undefined);
        return;
      }
      const result = await research({ op: "getPaper", paperId: paper.id });
      if (result.op !== "getPaper") return;
      setDetail(result.detail);
      setDetailNotes(result.detail.paper.notes);
      setDetailLicense(result.detail.paper.enteredLicense ?? "");
      setOpen(true);
      // Link choices come from Main's current local records and the Library list already on the page.
      const choices: LinkChoice[] = models.map((model) => ({
        kind: "model",
        id: model.id,
        label: `Model · ${model.name}`,
      }));
      const state = await call({ op: "state" }).catch(() => undefined);
      for (const job of state?.state?.jobs ?? [])
        choices.push({ kind: "training-job", id: job.id, label: `Training job · ${job.name}` });
      for (const adapter of state?.state?.adapters ?? [])
        choices.push({
          kind: "adapter",
          id: adapter.record.id,
          label: `Adapter · ${adapter.record.name}`,
        });
      for (const evaluation of state?.state?.lifecycle?.evaluationRecords ?? [])
        choices.push({
          kind: "evaluation",
          id: evaluation.id,
          label: `Evaluation · ${paperEvaluationLinkLabel(evaluation)}`,
        });
      const downloads = await call({ op: "listDatasetDownloads" }).catch(() => undefined);
      if (downloads?.datasetCatalogResult?.op === "listDatasetDownloads") {
        for (const download of downloads.datasetCatalogResult.downloads) {
          if (download.status === "completed")
            choices.push({
              kind: "dataset",
              id: download.id,
              label: `Dataset · ${download.repoId} · ${download.filePath}`,
            });
        }
      }
      setLinkChoices(choices);
      setLinkChoice("");
    });

  const refreshDetail = async () => {
    const refreshed = await research({ op: "getPaper", paperId: paper.id });
    if (refreshed.op === "getPaper") setDetail(refreshed.detail);
    await onChanged();
  };

  const saveNotes = () =>
    run(async () => {
      const result = await research({
        op: "updatePaperNotes",
        paperId: paper.id,
        notes: detailNotes,
        enteredLicense: detailLicense.trim(),
      });
      if (result.op === "updatePaperNotes")
        onNotice("Notes saved. Fetched bibliographic metadata is unchanged.");
      await onChanged();
    });

  const applyLink = () =>
    run(async () => {
      const choice = linkChoices.find((item) => `${item.kind}:${item.id}` === linkChoice);
      if (!choice) throw new Error("Choose a dataset, model, adapter or training job to link.");
      await research({
        op: "linkPaper",
        paperId: paper.id,
        targetKind: choice.kind,
        targetId: choice.id,
      });
      await refreshDetail();
    });

  const removeLink = (kind: PaperLinkTargetKind, id: string) =>
    run(async () => {
      await research({ op: "unlinkPaper", paperId: paper.id, targetKind: kind, targetId: id });
      await refreshDetail();
    });

  const deletePaper = async () => {
    const accepted = await confirm({
      title: `Delete ${paper.title ?? paper.enteredSource}?`,
      description:
        "The stored copy, extracted text, notes and links are removed from this Mac. Linked datasets, models and jobs are not changed.",
      confirmLabel: "Delete paper",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (!accepted) return;
    void run(async () => {
      await research({ op: "deletePaper", paperId: paper.id });
      setOpen(false);
      setDetail(undefined);
      await onChanged();
    });
  };

  return (
    <div
      className="space-y-2 border-t border-border px-4 py-3 first:border-t-0"
      data-testid="research-paper"
      data-paper-id={paper.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ui-sm font-medium text-foreground">
              {paper.title ?? paper.enteredSource}
            </span>
            <Badge variant="outline">{SOURCE_LABELS[paper.sourceKind]}</Badge>
            {paper.arxivId ? <Badge variant="outline">arXiv:{paper.arxivId}</Badge> : null}
          </div>
          {paper.authors?.length ? (
            <div className="text-ui-xs text-foreground-subtle">{paper.authors.join(", ")}</div>
          ) : null}
          <div className="text-ui-xs text-foreground-subtle">
            {paper.publishedAt ? `Published ${paper.publishedAt.slice(0, 10)} · ` : ""}
            Retrieved {new Date(paper.retrievedAt).toLocaleDateString()}
            {licenseLine(paper) ? ` · License: ${licenseLine(paper)}` : " · No license recorded"}
            {paper.fileSHA256
              ? ` · SHA-256 ${paper.fileSHA256.slice(0, 12)}…`
              : " · No stored file"}
            {paper.extraction.status !== "ok"
              ? ` · Text extraction ${paper.extraction.status}`
              : ""}
          </div>
          {excerpt ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="papers-excerpt">
              {excerpt}
            </p>
          ) : null}
          {paper.links.length ? (
            <div
              className="flex flex-wrap gap-1.5 text-ui-xs text-foreground-subtle"
              data-testid="paper-links"
            >
              {paper.links.map((link) => (
                <span
                  key={`${link.targetKind}:${link.targetId}`}
                  className="rounded border border-border px-1.5 py-0.5"
                >
                  {link.targetKind} · {link.label}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid="papers-open"
            onClick={() => void toggle()}
          >
            {open ? "Close" : "Open"}
          </Button>
          {(paper.sourceUrl ?? paper.pdfUrl) ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Open the paper's source page"
              onClick={() => void openExternal(paper.sourceUrl ?? paper.pdfUrl!)}
            >
              <ExternalLinkIcon aria-hidden="true" />
            </Button>
          ) : null}
          {paper.localPdfPath ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Show the stored PDF in Finder"
              onClick={() => onReveal(paper.localPdfPath!)}
            >
              <FolderOpenIcon aria-hidden="true" />
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void deletePaper()}
          >
            Delete
          </Button>
        </div>
      </div>
      {open && detail ? (
        <div className="space-y-3 pt-1" data-testid="paper-detail">
          {detail.fileProblem ? (
            <p role="alert" className="text-ui-xs text-destructive">
              {detail.fileProblem}
            </p>
          ) : null}
          {paper.abstract ? (
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              {paper.abstract}
            </p>
          ) : null}
          <div className="text-ui-xs text-foreground-subtle">
            Source: <span className="font-mono">{paper.enteredSource}</span>
            {paper.doi ? ` · DOI ${paper.doi}` : ""}
            {paper.fileSHA256 ? ` · Full SHA-256 ${paper.fileSHA256}` : ""}
            {paper.extraction.reason ? ` · ${paper.extraction.reason}` : ""}
          </div>
          {detail.text ? (
            <pre
              className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border p-2 text-ui-xs text-foreground-subtle"
              data-testid="paper-text"
            >
              {detail.text.slice(0, 4000)}
            </pre>
          ) : (
            <p className="text-ui-xs text-foreground-subtle">
              No extracted text is stored for this paper.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <label className="flex min-w-72 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Notes
              <Textarea
                value={detailNotes}
                aria-label="Paper detail notes"
                rows={3}
                onChange={(event) => setDetailNotes(event.target.value)}
              />
            </label>
            <label className="flex w-64 flex-col gap-1 text-ui-xs text-foreground-subtle">
              License / terms as entered
              <Input
                value={detailLicense}
                aria-label="Paper detail license as entered"
                onChange={(event) => setDetailLicense(event.target.value)}
              />
            </label>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void saveNotes()}
          >
            Save notes
          </Button>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Link to a dataset, model, adapter or training job
              <Select value={linkChoice} onValueChange={setLinkChoice}>
                <SelectTrigger aria-label="Link target" className="w-80">
                  <SelectValue placeholder="Choose a record…" />
                </SelectTrigger>
                <SelectContent>
                  {linkChoices.map((choice) => (
                    <SelectItem
                      key={`${choice.kind}:${choice.id}`}
                      value={`${choice.kind}:${choice.id}`}
                    >
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !linkChoice}
              data-testid="paper-link-add"
              onClick={() => void applyLink()}
            >
              Link paper
            </Button>
          </div>
          {detail.paper.links.length ? (
            <ul className="space-y-1 text-ui-xs text-foreground-subtle">
              {detail.paper.links.map((link) => (
                <li key={`${link.targetKind}:${link.targetId}`} className="flex items-center gap-2">
                  <span>
                    {link.targetKind} · {link.label}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void removeLink(link.targetKind, link.targetId)}
                  >
                    Unlink
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
