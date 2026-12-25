/**
 * Publish… (specs/publishing.md): choose a destination the user owns, preview exactly what is sent
 * with the secret scan, publish on an explicit click, and list or revoke earlier publications.
 * The dialog sends nothing on its own; every network action is the Publish or Revoke button.
 */
import { CopyIcon, ExternalLinkIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import {
  PUBLISH_PREVIEW_MAX_CHARS,
  scanPublishFiles,
  type PublishDestination,
  type PublishFileInput,
  type PublishRecord,
  type PublishScannedFile,
  type PublishSubject,
} from "@orvlet/shared/publishing";
import type { IPublishingService } from "@orvlet/services";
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
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { logger } from "@/logger.js";
import { AddDestination } from "./AddPublishDestination.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export interface PublishDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subject: PublishSubject;
  /** Builds the files on open (conversation rendering or the artifact version's files). */
  loadFiles: () => Promise<PublishFileInput[]>;
  service: IPublishingService | undefined;
  platform: Pick<IPlatformService, "selectDirectory" | "openExternal"> & Partial<Pick<IPlatformService, "writeClipboardText">>;
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** One file exactly as it is sent: redacted text, with any cut stated and expandable. */
function PublishFilePreview(props: { file: PublishScannedFile; defaultOpen: boolean }) {
  const { file } = props;
  const [showAll, setShowAll] = useState(false);
  const text = file.text ?? "";
  const hidden = showAll ? 0 : Math.max(0, text.length - PUBLISH_PREVIEW_MAX_CHARS);
  return (
    <li>
      <details open={props.defaultOpen} data-testid="publish-file">
        <summary className="flex cursor-pointer items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-ui-xs">{file.path}</span>
          <span className="text-ui-xs text-foreground-subtlest">{formatBytes(file.bytes)}</span>
          {file.binary ? <span className="text-ui-xs text-foreground-subtlest">binary, not scanned or shown</span> : null}
          {file.redactions > 0 ? <span className="text-ui-xs text-warning">{file.redactions} values replaced</span> : null}
        </summary>
        {file.binary ? null : (
          <>
            <pre
              className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-background p-2 font-mono text-ui-xs"
              data-testid="publish-preview"
            >
              {hidden > 0 ? text.slice(0, PUBLISH_PREVIEW_MAX_CHARS) : text}
            </pre>
            {hidden > 0 ? (
              <Button size="xs" variant="ghost" data-testid="publish-show-all" onClick={() => setShowAll(true)}>
                {hidden.toLocaleString("en-US")} more characters are sent — show all
              </Button>
            ) : null}
          </>
        )}
      </details>
    </li>
  );
}

export function PublishDialog(props: PublishDialogProps) {
  const { open, onOpenChange, title, subject, loadFiles, service, platform } = props;
  const confirm = useConfirmDialog();
  const [destinations, setDestinations] = useState<PublishDestination[]>([]);
  const [destinationId, setDestinationId] = useState<string>("");
  const [files, setFiles] = useState<PublishFileInput[] | null>(null);
  const [publications, setPublications] = useState<PublishRecord[]>([]);
  const [acceptRedaction, setAcceptRedaction] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [result, setResult] = useState<PublishRecord | null>(null);
  const subjectKey = JSON.stringify(subject);

  const refresh = useCallback(async () => {
    if (!service) return;
    const [nextDestinations, nextPublications] = await Promise.all([
      service.listDestinations(),
      service.listPublications({ subject: JSON.parse(subjectKey) as PublishSubject }),
    ]);
    setDestinations(nextDestinations);
    setPublications(nextPublications);
    setDestinationId((current) => (current && nextDestinations.some((d) => d.id === current) ? current : (nextDestinations[0]?.id ?? "")));
  }, [service, subjectKey]);

  // The files are built once per opening; callers may pass a new loadFiles on every render.
  const loadFilesRef = useRef(loadFiles);
  loadFilesRef.current = loadFiles;
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setFiles(null);
    setResult(null);
    setError(null);
    setAcceptRedaction(false);
    void refresh().catch((reason: unknown) => {
      if (!cancelled) setError(errorText(reason));
    });
    void loadFilesRef
      .current()
      .then((next) => {
        if (!cancelled) setFiles(next);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(errorText(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [open, refresh]);

  const destination = destinations.find((candidate) => candidate.id === destinationId) ?? null;
  const scan = useMemo(
    () => (files && destination ? scanPublishFiles(files, destination.kind, title) : null),
    [destination, files, title],
  );
  const canPublish =
    Boolean(service && destination && scan && scan.problems.length === 0) &&
    (scan?.redactions === 0 || acceptRedaction) &&
    !busy;

  const publish = async () => {
    if (!service || !destination || !files) return;
    setBusy(true);
    setError(null);
    try {
      const record = await service.publish({ destinationId: destination.id, title, subject, files, acceptRedaction });
      setResult(record);
      await refresh();
    } catch (reason) {
      logger.warn("[publishing] publish failed", reason);
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (record: PublishRecord) => {
    if (!service) return;
    const approved = await confirm({
      title: "Revoke this publication?",
      description:
        record.kind === "gist"
          ? "The secret gist is deleted from GitHub. Anyone with the link can no longer open it."
          : "The published files are deleted from the folder. Files changed since publishing are kept.",
      confirmLabel: "Revoke",
    });
    if (!approved) return;
    try {
      const revoked = await service.revoke({ id: record.id });
      toast(revoked.keptFiles?.length ? `Revoked; ${revoked.keptFiles.length} changed files were kept` : "Revoked");
      await refresh();
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    }
  };

  const copyLink = async (link: string) => {
    try {
      if (platform.writeClipboardText) await platform.writeClipboardText(link);
      else await navigator.clipboard.writeText(link);
      toast("Link copied");
    } catch {
      toast("The link could not be copied");
    }
  };
  const openLink = (link: string) => {
    if (/^https?:\/\//.test(link)) platform.openExternal(link);
  };

  const removeDestination = async (target: PublishDestination) => {
    if (!service) return;
    const approved = await confirm({
      title: "Remove this destination?",
      description: `“${target.name}” is removed from the list. Nothing already published is deleted; revoke those first if you want them gone.`,
      confirmLabel: "Remove",
    });
    if (!approved) return;
    try {
      await service.removeDestination({ id: target.id });
      await refresh();
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    }
  };

  const redactedFiles = scan?.files.filter((file) => file.redactions > 0) ?? [];
  const redactedPlaces = [
    ...(scan && scan.titleRedactions > 0 ? ["the title"] : []),
    ...redactedFiles.map((file) => file.path),
  ];
  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent data-testid="publish-dialog" className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Publish</DialogTitle>
          <DialogDescription>
            Send {title ? `“${title}”` : "this"} to a place you own. Nothing is sent until you press Publish.
          </DialogDescription>
        </DialogHeader>
        {!service ? (
          <p className="text-ui-sm text-foreground-subtle">Publishing is not available in this window.</p>
        ) : (
          <div className="flex max-h-[65vh] flex-col gap-3 overflow-auto">
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-ui-sm text-foreground" htmlFor="publish-destination">
                Destination
              </label>
              <Select value={toSelectValue(destinationId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setDestinationId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 min-w-56 text-ui-sm" id="publish-destination" data-testid="publish-destination">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {destinations.length === 0 ? <SelectItem value={SELECT_EMPTY_VALUE}>No destination yet</SelectItem> : null}
                {destinations.map((candidate) => (
                  <SelectItem value={candidate.id} key={candidate.id}>
                    {candidate.kind === "gist" ? candidate.name : `Folder: ${candidate.name}`}
                  </SelectItem>
                ))}
              </SelectContent>
</Select>
              <Button size="xs" variant="ghost" aria-expanded={adding} onClick={() => setAdding((value) => !value)}>
                Add destination…
              </Button>
              {destination ? (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label="Remove this destination"
                  onClick={() => void removeDestination(destination)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              ) : null}
            </div>
            {adding || destinations.length === 0 ? (
              <AddDestination
                service={service}
                platform={platform}
                onAdded={(added) => {
                  setAdding(false);
                  setDestinationId(added.id);
                  void refresh();
                }}
              />
            ) : null}
            {files === null && !error ? <p className="text-ui-sm text-foreground-subtle">Preparing the preview…</p> : null}
            {scan ? (
              <section aria-label="What will be published" className="flex flex-col gap-2">
                <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-ui-sm" data-testid="publish-metadata">
                  <dt className="text-foreground-subtle">Title</dt>
                  <dd className="min-w-0 break-words font-mono text-ui-xs" data-testid="publish-sent-title">
                    {destination?.kind === "gist" ? scan.description : scan.title}
                  </dd>
                </dl>
                {scan.problems.map((problem) => (
                  <p key={problem} className="text-ui-sm text-destructive">
                    {problem}
                  </p>
                ))}
                <ul className="flex flex-col gap-1 text-ui-sm" data-testid="publish-files">
                  {scan.files.map((file, index) => (
                    <PublishFilePreview key={file.path} file={file} defaultOpen={index === 0} />
                  ))}
                </ul>
                {scan.redactions > 0 ? (
                  <label className="flex items-start gap-2 text-ui-sm" data-testid="publish-accept-redaction">
                    <Checkbox checked={acceptRedaction} onCheckedChange={(value) => setAcceptRedaction(value === true)} />
                    <span>
                      Publish with {scan.redactions} values replaced by [REDACTED] or [USER_PATH] (in{" "}
                      {redactedPlaces.join(", ")}). The original values are never published.
                    </span>
                  </label>
                ) : null}
              </section>
            ) : null}
            {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
            {result ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2" data-testid="publish-result">
                <span className="min-w-0 flex-1 truncate text-ui-sm">{result.link}</span>
                <Button size="xs" variant="outline" onClick={() => void copyLink(result.link)}>
                  <CopyIcon className="size-3.5" /> Copy link
                </Button>
                {/^https?:\/\//.test(result.link) ? (
                  <Button size="xs" variant="outline" onClick={() => openLink(result.link)}>
                    <ExternalLinkIcon className="size-3.5" /> Open
                  </Button>
                ) : null}
              </div>
            ) : null}
            {publications.length > 0 ? (
              <section aria-label="Published" className="flex flex-col gap-1">
                <h3 className="text-ui-xs font-medium text-foreground-subtle">Published</h3>
                <ul className="flex flex-col gap-1" data-testid="publish-records">
                  {publications.map((record) => (
                    <li key={record.id} className="flex flex-wrap items-center gap-2 text-ui-sm">
                      <span className="min-w-0 flex-1 truncate">
                        {record.destinationName} · {new Date(record.createdAt).toLocaleString()}
                        {record.revokedAt ? " · revoked" : ""}
                      </span>
                      {!record.revokedAt ? (
                        <>
                          <Button size="xs" variant="ghost" onClick={() => void copyLink(record.link)}>
                            Copy link
                          </Button>
                          <Button size="xs" variant="ghost" data-testid="publish-revoke" onClick={() => void revoke(record)}>
                            Revoke
                          </Button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button data-testid="publish-submit" disabled={!canPublish} onClick={() => void publish()}>
            {busy ? "Publishing…" : "Publish"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
