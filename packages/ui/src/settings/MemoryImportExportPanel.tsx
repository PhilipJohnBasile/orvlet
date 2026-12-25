/* eslint-disable max-lines -- the import panel keeps its prompt, paste, review, job controls and export in one place. */
// Settings → Memory → Import and export (row 1878, specs/memory-import-export.md): a prompt to copy
// into another assistant, a box for its answer, the proposed entries to accept one by one, and the
// project's own memory as text. Nothing is saved until the user accepts entries.
import { useEffect, useMemo, useRef, useState } from "react";
import type { OrvletMemoryReviewResult, OrvletMemoryRevision } from "@orvlet/shared";
import { testId } from "@orvlet/shared";
import {
  formatMemoryExport,
  MEMORY_IMPORT_PROMPT,
  parseMemoryImport,
  type MemoryImportProposal,
} from "@orvlet/shared/memory-import";
import {
  createMemoryImportJob,
  memoryImportView,
  parseMemoryImportJob,
  retryMemoryImportItems,
  runMemoryImportJob,
  type MemoryImportJobState,
} from "@orvlet/shared/memory-import-batch";
import {
  MemoryImportJobPanel,
  TID_MEMORY_IMPORT_JOB,
  TID_MEMORY_IMPORT_JOB_CLEAR,
  TID_MEMORY_IMPORT_JOB_FAILED,
  TID_MEMORY_IMPORT_JOB_RESUME,
  TID_MEMORY_IMPORT_JOB_RETRY,
  TID_MEMORY_IMPORT_JOB_RETRY_ALL,
  TID_MEMORY_IMPORT_JOB_STATE,
} from "@/settings/MemoryImportJobPanel.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const TID_MEMORY_IMPORT_PROMPT = "settings-memory-import-prompt";
export const TID_MEMORY_IMPORT_COPY_PROMPT = "settings-memory-import-copy-prompt";
export const TID_MEMORY_IMPORT_PASTE = "settings-memory-import-paste";
export const TID_MEMORY_IMPORT_REVIEW = "settings-memory-import-review";
export const TID_MEMORY_IMPORT_ENTRY = "settings-memory-import-entry";
export const TID_MEMORY_IMPORT_SAVE = "settings-memory-import-save";
export const TID_MEMORY_EXPORT_SHOW = "settings-memory-export-show";
export const TID_MEMORY_EXPORT_TEXT = "settings-memory-export-text";
export const TID_MEMORY_EXPORT_COPY = "settings-memory-export-copy";
export {
  TID_MEMORY_IMPORT_JOB,
  TID_MEMORY_IMPORT_JOB_CLEAR,
  TID_MEMORY_IMPORT_JOB_FAILED,
  TID_MEMORY_IMPORT_JOB_RESUME,
  TID_MEMORY_IMPORT_JOB_RETRY,
  TID_MEMORY_IMPORT_JOB_RETRY_ALL,
  TID_MEMORY_IMPORT_JOB_STATE,
};

const MEMORY_IMPORT_LARGE = 20;
const MEMORY_IMPORT_JOB_STORAGE = "orvlet-memory-import-job-v1";

interface ImportEntry {
  description: string;
  content: string;
  type?: "user" | "feedback" | "project" | "reference";
}

function encodeEntry(entry: ImportEntry): string {
  return JSON.stringify(entry);
}

function decodeEntry(text: string): ImportEntry | null {
  try {
    const value = JSON.parse(text) as ImportEntry;
    return typeof value?.description === "string" && typeof value?.content === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

function jobStorageKey(workspaceId: string): string {
  return `${MEMORY_IMPORT_JOB_STORAGE}:${workspaceId}`;
}

function loadStoredJob(workspaceId: string): MemoryImportJobState | undefined {
  try {
    return parseMemoryImportJob(localStorage.getItem(jobStorageKey(workspaceId)) ?? "");
  } catch {
    return undefined;
  }
}

function storeJob(workspaceId: string, job: MemoryImportJobState | null): void {
  try {
    if (job) localStorage.setItem(jobStorageKey(workspaceId), JSON.stringify(job));
    else localStorage.removeItem(jobStorageKey(workspaceId));
  } catch {
    // A full or unavailable local storage only loses the resume checkpoint, never the saved entries.
  }
}

function copyJob(job: MemoryImportJobState): MemoryImportJobState {
  return JSON.parse(JSON.stringify(job)) as MemoryImportJobState;
}

type Blocked = "identifier" | "secret" | "sensitive" | undefined;

function blockedReason(proposal: MemoryImportProposal, includeSensitive: boolean): Blocked {
  if (proposal.flags.some((flag) => flag.kind === "identifier")) return "identifier";
  if (proposal.flags.some((flag) => flag.kind === "secret")) return "secret";
  if (!includeSensitive && proposal.flags.some((flag) => flag.kind === "sensitive"))
    return "sensitive";
  return undefined;
}

async function copyText(text: string, done: string, failed: string): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText)
      throw new Error("clipboard-unavailable");
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast(failed, { variant: "warning" });
  }
}

export function MemoryImportExportPanel({
  data,
  projectLabel,
  workspaceId,
  busy,
  revise,
}: {
  data: OrvletMemoryReviewResult;
  projectLabel?: string;
  workspaceId: string;
  busy: boolean;
  revise: (revision: OrvletMemoryRevision) => Promise<boolean>;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const [pasted, setPasted] = useState("");
  const [parsed, setParsed] = useState<ReturnType<typeof parseMemoryImport> | null>(null);
  const [accepted, setAccepted] = useState<ReadonlySet<number>>(new Set());
  const [job, setJob] = useState<MemoryImportJobState | null>(
    () => loadStoredJob(workspaceId) ?? null,
  );
  const [building, setBuilding] = useState(false);
  const [running, setRunning] = useState(false);
  const [jobError, setJobError] = useState<string | null>(null);
  const runningRef = useRef(false);
  const autoResumed = useRef(false);
  const [exportShown, setExportShown] = useState(false);
  const exportText = useMemo(
    () =>
      exportShown
        ? formatMemoryExport(
            data.memories.filter((memory) => memory.status === "shown"),
            projectLabel ? { projectLabel } : {},
          )
        : "",
    [data.memories, exportShown, projectLabel],
  );

  const jobView = memoryImportView(job ?? undefined, building);
  const review = (): void => {
    const next = parseMemoryImport(pasted);
    setParsed(next.proposals.length >= MEMORY_IMPORT_LARGE ? null : next);
    setAccepted(
      new Set(
        next.proposals
          .filter((proposal) => blockedReason(proposal, data.includeSensitive) === undefined)
          .map((proposal) => proposal.id),
      ),
    );
    if (next.proposals.length >= MEMORY_IMPORT_LARGE) {
      // Stay in "Building the import…" until the first batch is checkpointed: the review is parsed
      // synchronously, so the visible build is the first batch of saves (specs/memory-import-batches.md).
      setBuilding(true);
      setTimeout(() => startLargeImport(next.proposals), 0);
    }
  };
  const save = (): void => {
    if (!parsed) return;
    const entries = parsed.proposals
      .filter((proposal) => accepted.has(proposal.id))
      .map((proposal) => ({
        description: proposal.description,
        content: proposal.content,
        type: proposal.type,
      }));
    if (entries.length === 0) return;
    void revise({ action: "importMemories", entries }).then((ok) => {
      if (ok) {
        setParsed(null);
        setPasted("");
        setAccepted(new Set());
      }
    });
  };

  // A large import is batched and checkpointed (specs/memory-import-batches.md, row 2520): each batch
  // is saved through the same revision path, a failed entry retries three times, and the JSON job stays
  // in local storage so reopening Settings resumes the pending entries without repeating saved ones.
  const saveJob = (next: MemoryImportJobState | null): void => {
    storeJob(workspaceId, next);
    setJob(next ? copyJob(next) : null);
  };
  const runJob = async (next: MemoryImportJobState): Promise<void> => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setJobError(null);
    try {
      const result = await runMemoryImportJob(
        next,
        async (text) => {
          const entry = decodeEntry(text);
          if (!entry) throw new Error("The entry could not be read");
          const ok = await revise({ action: "importMemories", entries: [entry] });
          if (!ok) throw new Error("The memory store refused the entry");
        },
        {
          onCheckpoint: async (checkpoint) => {
            setBuilding(false);
            storeJob(workspaceId, checkpoint);
            setJob(copyJob(checkpoint));
          },
        },
      );
      storeJob(workspaceId, result);
      setJob(copyJob(result));
    } catch (error) {
      setJobError(error instanceof Error ? error.message : String(error));
    } finally {
      runningRef.current = false;
      setRunning(false);
      setBuilding(false);
    }
  };
  // Reopening the panel (or the app) resumes an interrupted import from its checkpoint.
  useEffect(() => {
    if (autoResumed.current) return;
    const stored = loadStoredJob(workspaceId);
    if (!stored || memoryImportView(stored) !== "running") return;
    autoResumed.current = true;
    void runJob(stored);
    // runJob is stable enough for the one resume; the guard stops repeats.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);
  const startLargeImport = (proposals: ReturnType<typeof parseMemoryImport>["proposals"]): void => {
    const entries = proposals
      .filter((proposal) => blockedReason(proposal, data.includeSensitive) === undefined)
      .map((proposal) => ({
        description: proposal.description,
        content: proposal.content,
        type: proposal.type,
      }));
    if (entries.length === 0) {
      setJob(null);
      storeJob(workspaceId, null);
      setBuilding(false);
      return;
    }
    const next = createMemoryImportJob(entries.map(encodeEntry));
    saveJob(next);
    void runJob(next);
  };
  const retry = (id?: string): void => {
    if (!job) return;
    const next = copyJob(job);
    if (retryMemoryImportItems(next, id) === 0) return;
    saveJob(next);
    void runJob(next);
  };
  const clearJob = (): void => {
    saveJob(null);
    setJobError(null);
  };

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <h4 className="text-ui-sm font-medium text-foreground">
          {t("settings.memory.import.title")}
        </h4>
        <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.import.step1")}</p>
        <Textarea
          data-testid={TID_MEMORY_IMPORT_PROMPT}
          readOnly
          rows={5}
          value={MEMORY_IMPORT_PROMPT}
          aria-label={t("settings.memory.import.promptLabel")}
        />
        <Button
          size="sm"
          variant="outline"
          data-testid={TID_MEMORY_IMPORT_COPY_PROMPT}
          onClick={() =>
            void copyText(
              MEMORY_IMPORT_PROMPT,
              t("settings.memory.import.copied"),
              t("settings.memory.import.copyFailed"),
            )
          }
        >
          {t("settings.memory.import.copyPrompt")}
        </Button>
        <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.import.step2")}</p>
        <Textarea
          data-testid={TID_MEMORY_IMPORT_PASTE}
          rows={6}
          value={pasted}
          maxLength={200_000}
          placeholder={t("settings.memory.import.pastePlaceholder")}
          aria-label={t("settings.memory.import.pasteLabel")}
          onChange={(event) => {
            setPasted(event.target.value);
            setParsed(null);
          }}
        />
        <Button
          size="sm"
          variant="outline"
          disabled={busy || running || building || pasted.trim() === ""}
          data-testid={TID_MEMORY_IMPORT_REVIEW}
          onClick={review}
        >
          {t("settings.memory.import.review")}
        </Button>
      </div>

      {job || building ? (
        <MemoryImportJobPanel
          job={job}
          view={jobView}
          building={building}
          running={running}
          error={jobError}
          onResume={() => job && void runJob(copyJob(job))}
          onRetry={retry}
          onClear={clearJob}
        />
      ) : null}

      {parsed ? (
        <div className="space-y-2">
          {parsed.proposals.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">{t("settings.memory.import.none")}</p>
          ) : (
            <>
              <p className="text-ui-sm text-foreground-subtle">
                {t("settings.memory.import.reviewHelp", { count: parsed.proposals.length })}
              </p>
              <div className="overflow-hidden rounded-xl bg-surface">
                {parsed.proposals.map((proposal) => {
                  const blocked = blockedReason(proposal, data.includeSensitive);
                  return (
                    <label
                      key={proposal.id}
                      data-testid={testId(TID_MEMORY_IMPORT_ENTRY, String(proposal.id))}
                      className="flex min-w-0 items-start gap-3 border-b border-border/50 px-4 py-2 last:border-b-0"
                    >
                      <Checkbox
                        className="mt-1"
                        checked={accepted.has(proposal.id) && blocked === undefined}
                        disabled={blocked !== undefined}
                        aria-label={proposal.description}
                        onCheckedChange={(checked) =>
                          setAccepted((previous) => {
                            const next = new Set(previous);
                            if (checked === true) next.add(proposal.id);
                            else next.delete(proposal.id);
                            return next;
                          })
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-ui-sm text-foreground">{proposal.content}</span>
                        <span className="block text-ui-sm text-foreground-subtle">
                          {t(`settings.memory.import.type.${proposal.type}`)}
                          {blocked ? ` · ${t(`settings.memory.import.blocked.${blocked}`)}` : ""}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {parsed.truncated ? (
                <p className="text-ui-sm text-foreground-subtle">
                  {t("settings.memory.import.truncated")}
                </p>
              ) : null}
              <Button
                size="sm"
                disabled={busy || accepted.size === 0}
                data-testid={TID_MEMORY_IMPORT_SAVE}
                onClick={save}
              >
                {t("settings.memory.import.save", { count: accepted.size })}
              </Button>
            </>
          )}
        </div>
      ) : null}

      <div className="space-y-2">
        <h4 className="text-ui-sm font-medium text-foreground">
          {t("settings.memory.export.title")}
        </h4>
        <p className="text-ui-sm text-foreground-subtle">
          {t("settings.memory.export.description")}
        </p>
        <Button
          size="sm"
          variant="outline"
          data-testid={TID_MEMORY_EXPORT_SHOW}
          onClick={() => setExportShown(true)}
        >
          {t("settings.memory.export.show")}
        </Button>
        {exportShown ? (
          <>
            <Textarea
              data-testid={TID_MEMORY_EXPORT_TEXT}
              readOnly
              rows={10}
              value={exportText}
              aria-label={t("settings.memory.export.title")}
            />
            <Button
              size="sm"
              variant="outline"
              data-testid={TID_MEMORY_EXPORT_COPY}
              onClick={() =>
                void copyText(
                  exportText,
                  t("settings.memory.export.copied"),
                  t("settings.memory.import.copyFailed"),
                )
              }
            >
              {t("settings.memory.export.copy")}
            </Button>
          </>
        ) : null}
      </div>
    </div>
  );
}
