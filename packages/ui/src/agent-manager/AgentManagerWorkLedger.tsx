// Work ledger section of the Agent Manager (specs/work-ledger.md, ledger row 2901): the project's
// requirements, the next easiest row, claims with their age, holds and filed verdicts. The user
// adds a row, claims one or releases their claim; agents claim and file through `orvlet ledger`,
// and the fold is the coordinator that accepts or refuses each change. The Local Host serves the
// ledger; this view keeps only the last snapshot it read and re-reads it every three seconds.
import { useCallback, useEffect, useState } from "react";
import { ListChecksIcon, RefreshCw } from "lucide-react";
import type { IWorkLedgerService, WorkLedgerUserChange } from "@orvlet/services";
import type { WorkLedgerSize, WorkLedgerSnapshot } from "@orvlet/shared/work-ledger";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  workLedgerClaimAgeText,
  workLedgerGroups,
  workLedgerHoldText,
  workLedgerNextText,
  workLedgerRowMeta,
  workLedgerRowSecondary,
  workLedgerStaleText,
  workLedgerSummaryText,
} from "@/agent-manager/workLedgerModel.js";

const REFRESH_MS = 3_000;

export interface WorkLedgerProject {
  workspacePath: string;
  workspaceIdentity?: string;
  label: string;
}

export function workLedgerProjectKey(project: WorkLedgerProject): string {
  return project.workspaceIdentity?.trim() || project.workspacePath;
}

function useWorkLedger(service: IWorkLedgerService | null, project: WorkLedgerProject | null) {
  const workspacePath = project?.workspacePath ?? null;
  const workspaceIdentity = project?.workspaceIdentity;
  const [ledger, setLedger] = useState<WorkLedgerSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!service || !workspacePath) return;
    try {
      setLedger(await service.getWorkLedger({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
      setError(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[work-ledger] could not read the ledger", { error: message });
      setError(message);
    }
  }, [service, workspaceIdentity, workspacePath]);
  useEffect(() => {
    setLedger(null);
    if (!service || !workspacePath) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh, service, workspacePath]);
  return { ledger, setLedger, error, refresh };
}

export function AgentManagerWorkLedger({ projects }: { projects: readonly WorkLedgerProject[] }) {
  const service = useOptionalBaseWorkspaceServices()?.workLedgerService ?? null;
  if (!service) return null;
  return <WorkLedgerPanel service={service} projects={projects} />;
}

export function WorkLedgerPanel({ service, projects }: { service: IWorkLedgerService; projects: readonly WorkLedgerProject[] }) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = projects.find((project) => workLedgerProjectKey(project) === selectedKey) ?? projects[0] ?? null;
  const workspacePath = selected?.workspacePath ?? null;
  const workspaceIdentity = selected?.workspaceIdentity;
  const { ledger, setLedger, error, refresh } = useWorkLedger(service, selected);
  const [notes, setNotes] = useState("");
  const [number, setNumber] = useState("");
  const [requirement, setRequirement] = useState("");
  const [size, setSize] = useState<WorkLedgerSize>("S");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const now = Date.now();
  const groups = workLedgerGroups(ledger);
  const stale = workLedgerStaleText(ledger, now);
  const hold = workLedgerHoldText(ledger);

  const change = useCallback(
    async (next: WorkLedgerUserChange) => {
      if (!service || !workspacePath) return false;
      setPending(true);
      try {
        const result = await service.changeWorkLedger({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          change: next,
        });
        setLedger(result.ledger);
        setNotice(result.ok ? null : result.message);
        return result.ok;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[work-ledger] change failed", { error: message });
        setNotice(message);
        return false;
      } finally {
        setPending(false);
      }
    },
    [service, setLedger, workspaceIdentity, workspacePath],
  );

  const [addRowOpen, setAddRowOpen] = useState(false);
  if (!service || projects.length === 0) return null;
  const totalRows = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const showAddRowForm = totalRows > 0 || addRowOpen;
  return (
    <section aria-label="Work ledger" data-testid="agent-manager-work-ledger" className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div className="flex min-w-0 items-center gap-2 py-0.5">
        <ListChecksIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="text-ui-lg font-medium text-foreground">Work ledger</h2>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtlest" data-testid="work-ledger-summary">
          {workLedgerSummaryText(ledger)}
        </span>
        {projects.length > 1 ? (
          <Select value={selected ? workLedgerProjectKey(selected) : ""} onValueChange={setSelectedKey}>
            <SelectTrigger size="sm" className="ml-auto h-7 text-ui-sm" aria-label="Project of the work ledger">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projects.map((project) => (
                <SelectItem key={workLedgerProjectKey(project)} value={workLedgerProjectKey(project)}>
                  {project.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {totalRows === 0 && !addRowOpen ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={projects.length > 1 ? "" : "ml-auto"}
            onClick={() => setAddRowOpen(true)}
          >
            Add row
          </Button>
        ) : null}
        <ToolbarIconButton
          label="Refresh work ledger"
          icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          size="icon-sm"
          className={projects.length > 1 || (totalRows === 0 && !addRowOpen) ? "" : "ml-auto"}
          onClick={() => void refresh()}
        />
      </div>
      {ledger ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="work-ledger-next">
          {workLedgerNextText(ledger)}
        </p>
      ) : null}
      {stale ? (
        <p role="status" className="text-ui-sm text-destructive" data-testid="work-ledger-stale">
          {stale}
        </p>
      ) : null}
      {hold ? (
        <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="work-ledger-hold">
          {hold}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          Could not read the work ledger: {error}
        </p>
      ) : null}
      {notice ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="work-ledger-notice">
          {notice}
        </p>
      ) : null}
      {showAddRowForm ? (
        <form
          className="flex flex-wrap items-end gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const i = Number(number);
            const text = requirement.trim();
            if (!Number.isInteger(i) || i <= 0 || !text) return;
            void change({ kind: "add", i, requirement: text, size, ...(notes.trim() ? { notes: notes.trim() } : {}) }).then((ok) => {
              if (ok) {
                setNotes("");
                setNumber("");
                setRequirement("");
                setSize("S");
              }
            });
          }}
        >
          <label className="flex w-16 flex-col gap-0.5 text-ui-sm text-foreground-subtle">
            No.
            <Input
              size="sm"
              className="w-16"
              value={number}
              inputMode="numeric"
              placeholder="1"
              aria-label="Number of the new work ledger row"
              onChange={(event) => setNumber(event.target.value.replace(/[^0-9]/gu, ""))}
            />
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-0.5 text-ui-sm text-foreground-subtle">
            Requirement
            <Input
              size="sm"
              className="min-w-0 flex-1"
              value={requirement}
              maxLength={2000}
              placeholder="What must be true"
              aria-label="Requirement of the new work ledger row"
              onChange={(event) => setRequirement(event.target.value)}
            />
          </label>
          <div className="flex flex-col gap-0.5 text-ui-sm text-foreground-subtle">
            <span>Size</span>
            <Select value={size} onValueChange={(value) => setSize(value as WorkLedgerSize)}>
              <SelectTrigger size="sm" className="h-7 w-16 text-ui-sm" aria-label="Size of the new work ledger row">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="S">S</SelectItem>
                <SelectItem value="M">M</SelectItem>
                <SelectItem value="L">L</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Input size="sm" maxLength={8000} aria-label="Notes" placeholder="Notes (optional)" value={notes} onChange={event => setNotes(event.target.value)} />
          <Button type="submit" variant="outline" size="sm" disabled={pending || !number.trim() || !requirement.trim()}>
            Add row
          </Button>
        </form>
      ) : null}
      {totalRows > 0 ? (
        <div className="grid grid-cols-1 gap-2 px-2 lg:grid-cols-3">
          {groups.map((group) => (
            <div key={group.status} className="flex min-w-0 flex-col gap-1.5" data-testid={`work-ledger-status-${group.status}`}>
              <h3 className="text-ui-sm font-medium text-foreground-subtle">
                {group.status} · {group.rows.length}
              </h3>
              <ul className="flex flex-col gap-1.5">
              {group.rows.map((row) => (
                <li key={row.i} data-testid="work-ledger-row" data-row={row.i} className="flex flex-col gap-1 rounded-lg border border-border px-2 py-1.5">
                  <span className="text-ui-base font-medium text-foreground">{row.requirement}</span>
                  <span className="text-ui-sm text-foreground-subtle">{workLedgerRowMeta(row)}</span>
                  {row.claim ? (
                    <span className="text-ui-sm text-foreground-subtlest">
                      Claimed {workLedgerClaimAgeText(row.claim.at, now)} ago
                    </span>
                  ) : null}
                  {workLedgerRowSecondary(row) ? (
                    <span className="line-clamp-2 text-ui-sm text-foreground-subtlest">{workLedgerRowSecondary(row)}</span>
                  ) : null}
                  <div className="flex flex-wrap gap-1">
                    {row.status !== "Have" && !row.claim && !row.hold ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        aria-label={`Claim row ${row.i}`}
                        onClick={() => void change({ kind: "claim", i: row.i, revision: row.revision })}
                      >
                        Claim
                      </Button>
                    ) : null}
                    {row.claim?.by === "user" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        aria-label={`Release row ${row.i}`}
                        onClick={() => void change({ kind: "release", i: row.i, revision: row.revision })}
                      >
                        Release
                      </Button>
                    ) : null}
                    {row.status !== "Have" && !row.hold && (
                      <form key={workspaceIdentity || workspacePath} className="flex items-center gap-1" onSubmit={event => {
                        event.preventDefault();
                        const reason = String(new window.FormData(event.currentTarget).get("reason") ?? "").trim();
                        if (reason) void change({ kind: "hold", i: row.i, revision: row.revision, reason });
                      }}>
                        <Input size="sm" name="reason" maxLength={1000} required aria-label={`Reason to hold row ${row.i}`} placeholder="Hold reason" />
                        <Button type="submit" variant="ghost" size="sm" disabled={pending}>Hold</Button>
                      </form>
                    )}
                    {row.hold ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        aria-label={`Release the hold on row ${row.i}`}
                        onClick={() => void change({ kind: "unhold", i: row.i, revision: row.revision })}
                      >
                        Unhold
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      ) : null}
    </section>
  );
}
