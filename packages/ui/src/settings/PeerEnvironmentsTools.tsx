// Settings → Remote control → Environments tools (specs/peer-environments.md): auto-balance of new
// threads, usage across environments, pull requests through another environment, and delegation over a
// link. Each result is shown as plain text; nothing is guessed when a machine does not report.
import { useCallback, useEffect, useState } from "react";
import {
  PLACEMENT_PREFERENCES,
  SOURCE_CONTROL_SHARE_LEVELS,
  type DelegationRecord,
  type PeerEnvironmentView,
  type PeerEnvironmentsAction,
  type PeerEnvironmentsQuery,
  type PeerEnvironmentsQueryResult,
  type PeerEnvironmentsState,
  type PlacementPreference,
  type SourceControlShareLevel,
} from "@orvlet/shared/peer-environments";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { PeerProjectGroups } from "@/settings/PeerProjectGroups.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const PLACEMENT_LABEL: Record<PlacementPreference, string> = { normal: "Normal", prefer: "Prefer", less: "Less often", manual: "Manual only" };
const SHARE_LABEL: Record<SourceControlShareLevel, string> = { off: "Off", read: "Read PRs", act: "Read and act" };
const percent = (value: number | null) => (value === null ? "unknown" : `${Math.round(value * 100)}%`);

export function usePeerQuery(query: ((query: PeerEnvironmentsQuery) => Promise<PeerEnvironmentsQueryResult>) | undefined) {
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async (input: PeerEnvironmentsQuery): Promise<PeerEnvironmentsQueryResult | null> => {
      if (!query) return null;
      try {
        setError(null);
        return await query(input);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "That did not work.");
        return null;
      }
    },
    [query],
  );
  return { run, error };
}

function ShareSelect({ value, onChange, testId, label }: { value: SourceControlShareLevel; onChange: (value: SourceControlShareLevel) => void; testId: string; label: string }) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as SourceControlShareLevel)}>
      <SelectTrigger size="lg" aria-label={label} className="w-44 justify-between" data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {SOURCE_CONTROL_SHARE_LEVELS.map((level) => (
          <SelectItem key={level} value={level}>
            {SHARE_LABEL[level]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function PeerSourceControlRow({ environment, act }: { environment: PeerEnvironmentView; act: (action: PeerEnvironmentsAction) => void }) {
  return (
    <SettingsRow
      label="Pull requests through this environment"
      description="Use this environment's signed-in GitHub access for review reads or actions. It works only when both machines choose it; no credential leaves the machine that holds it."
      control={
        <ShareSelect
          value={environment.sourceControl}
          label="Use this environment for pull requests"
          testId={`peer-sc-${environment.id}`}
          onChange={(level) => act({ type: "setSourceControl", environmentId: environment.id, level })}
        />
      }
    />
  );
}

export function DelegationBox({
  environment,
  records,
  act,
  busy,
}: {
  environment: PeerEnvironmentView;
  records: DelegationRecord[];
  act: (action: PeerEnvironmentsAction) => void;
  busy: boolean;
}) {
  const [projectName, setProjectName] = useState("");
  const [prompt, setPrompt] = useState("");
  if (!environment.link || environment.link.state !== "active") return null;
  const mine = records.filter((record) => record.linkId === environment.id);
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid={`peer-delegation-${environment.id}`}>
      <div className="text-ui-base font-medium">Delegate a task</div>
      <div className="text-ui-sm text-foreground-subtle">
        Runs as an ordinary thread in the matching project on {environment.name}; the result is kept here. The other machine must allow new tasks in that project.
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Project name" placeholder="Project name on the other machine" className="w-64" value={projectName} data-testid={`peer-delegate-project-${environment.id}`} onChange={(event) => setProjectName(event.target.value)} />
        <Input aria-label="Task" placeholder="What should it do?" className="min-w-64 flex-1" value={prompt} data-testid={`peer-delegate-prompt-${environment.id}`} onChange={(event) => setPrompt(event.target.value)} />
        <Button
          variant="secondary"
          disabled={busy || prompt.trim() === "" || projectName.trim() === ""}
          data-testid={`peer-delegate-${environment.id}`}
          onClick={() => {
            act({ type: "delegate", environmentId: environment.id, projectName: projectName.trim(), prompt });
            setPrompt("");
          }}
        >
          Delegate
        </Button>
      </div>
      {mine.length > 0 ? (
        <ul className="space-y-1 text-ui-sm" data-testid={`peer-delegation-list-${environment.id}`}>
          {mine.map((record) => (
            <li key={record.id} data-state={record.state} data-testid={`peer-delegation-item-${record.id}`}>
              <span className="font-medium">{record.state}</span> · {record.prompt.slice(0, 80)}
              {record.result ? ` → ${record.result.slice(0, 160)}` : ""}
              {record.failure ? ` — ${record.failure}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function PeerToolsPanel({
  state,
  act,
  query,
  busy,
}: {
  state: PeerEnvironmentsState;
  act: (action: PeerEnvironmentsAction) => void;
  query: (query: PeerEnvironmentsQuery) => Promise<PeerEnvironmentsQueryResult | null>;
  busy: boolean;
}) {
  const [placement, setPlacement] = useState<string | null>(null);
  const [usage, setUsage] = useState<string | null>(null);
  const [usageFilter, setUsageFilter] = useState<string>("all");
  const [pr, setPr] = useState<string | null>(null);
  const [repository, setRepository] = useState("");
  const [number, setNumber] = useState("");
  const connected = state.environments.filter((environment) => environment.connected);

  const showPlacement = async () => {
    const result = await query({ type: "placeDraft", draftId: "settings-preview" });
    if (result?.type !== "placeDraft") return;
    const rows = result.rows.map((row) => `${row.name}: CPU ${percent(row.cpuLoad)}, memory ${percent(row.memoryUsed)} (${PLACEMENT_LABEL[row.preference]}${row.reachable ? "" : ", not reachable"})`);
    const decision = result.decision;
    const chosenName = decision.kind === "auto" ? (result.rows.find((row) => row.environmentId === decision.environmentId)?.name ?? "that machine") : "";
    setPlacement(
      `${decision.kind === "auto" ? `A new thread would go to ${chosenName}. ${decision.reason}` : `Choose a machine yourself. ${decision.reason}`} ${rows.join(" · ")}`,
    );
  };
  const showUsage = async (filter: string) => {
    const result = await query(filter === "all" ? { type: "usage" } : { type: "usage", environmentIds: [filter] });
    if (result?.type !== "usage") return;
    const { usage: totals } = result;
    const parts = [`${totals.complete ? "" : "Partial: "}${totals.tokens.toLocaleString()} tokens · $${totals.costUsd.toFixed(2)}`];
    if (totals.scanning.length > 0) parts.push(`still scanning: ${totals.scanning.length}`);
    for (const notice of totals.notices) parts.push(notice.notice);
    setUsage(parts.join(" · "));
  };
  const showPr = async () => {
    const result = await query({ type: "routePullRequest", repository: repository.trim(), number: Number(number), operation: "pr-view" });
    if (result?.type !== "routePullRequest") return;
    setPr(`${result.answer.outcome}${result.answer.message ? `: ${result.answer.message}` : ""}${result.answer.output ? ` ${result.answer.output.slice(0, 300)}` : ""}`);
  };

  return (
    <div data-testid="peer-tools">
      <SwitchRow
        label="Auto-balance new threads"
        description="With two or more machines connected, the composer picks one from current CPU and memory and keeps it for that draft. Existing threads never move. If a check fails or every machine is full you choose."
        checked={state.autoBalance}
        disabled={busy || connected.length === 0}
        testId="peer-auto-balance"
        onChange={(enabled) => act({ type: "setAutoBalance", enabled })}
      />
      {state.autoBalance ? (
        <>
          <SettingsRow
            label="This Mac"
            description="How readily this Mac is chosen for new threads."
            control={
              <Select value={state.localPlacement} onValueChange={(value) => act({ type: "setLocalPlacement", preference: value as PlacementPreference })}>
                <SelectTrigger size="lg" aria-label="This Mac's placement" className="w-44 justify-between" data-testid="peer-local-placement">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PLACEMENT_PREFERENCES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {PLACEMENT_LABEL[option]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label="Where would a new thread go?"
            description={placement ?? "Checks each machine now."}
            control={
              <Button variant="outline" disabled={busy} data-testid="peer-place-draft" onClick={() => void showPlacement()}>
                Check now
              </Button>
            }
          />
          {placement ? <p className="px-4 pb-2 text-ui-sm text-foreground-subtle" data-testid="peer-place-result">{placement}</p> : null}
        </>
      ) : null}
      <SettingsRow
        label="Usage across environments"
        description="Totals from each machine's own provider history. A machine that cannot report shows a notice, never an estimate."
        control={
          <div className="flex items-center gap-2">
            <Select value={usageFilter} onValueChange={(value) => { setUsageFilter(value); void showUsage(value); }}>
              <SelectTrigger size="lg" aria-label="Environment" className="w-44 justify-between" data-testid="peer-usage-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All environments</SelectItem>
                <SelectItem value="local">This Mac</SelectItem>
                {state.environments.map((environment) => (
                  <SelectItem key={environment.id} value={environment.id}>
                    {environment.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" disabled={busy} data-testid="peer-usage-refresh" onClick={() => void showUsage(usageFilter)}>
              Show
            </Button>
          </div>
        }
      />
      {usage ? <p className={`px-4 pb-2 text-ui-sm text-foreground-subtle ${usage.includes("Partial") || usage.includes("still scanning") ? "opacity-60" : ""}`} data-testid="peer-usage-result" data-updating={usage.includes("still scanning") ? "true" : "false"}>{usage}</p> : null}
      <SettingsRow
        label="Share this Mac's pull-request access"
        description="Lets linked environments that also choose it read pull requests, or read and act, with this Mac's signed-in GitHub access. Off by default."
        control={<ShareSelect value={state.sharesSourceControl} label="Share pull-request access" testId="peer-share-sc" onChange={(level) => act({ type: "setSharesSourceControl", level })} />}
      />
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <Input aria-label="Repository" placeholder="owner/repository" className="w-56" value={repository} data-testid="peer-pr-repository" onChange={(event) => setRepository(event.target.value)} />
        <Input aria-label="Pull request number" placeholder="#" className="w-24" value={number} data-testid="peer-pr-number" onChange={(event) => setNumber(event.target.value)} />
        <Button variant="outline" disabled={busy || !/^[\w.-]+\/[\w.-]+$/u.test(repository.trim()) || !/^\d+$/u.test(number)} data-testid="peer-pr-view" onClick={() => void showPr()}>
          Read through another environment
        </Button>
      </div>
      {pr ? <p className="px-4 pb-2 text-ui-sm text-foreground-subtle" data-testid="peer-pr-result">{pr}</p> : null}
      <PeerProjectGroups state={state} act={act} query={query} busy={busy} />
    </div>
  );
}

/** Delegations, refreshed whenever the saved environments change. */
export function useDelegations(
  query: ((query: PeerEnvironmentsQuery) => Promise<PeerEnvironmentsQueryResult>) | undefined,
  tick: unknown,
): DelegationRecord[] {
  const [records, setRecords] = useState<DelegationRecord[]>([]);
  useEffect(() => {
    if (!query) return;
    let disposed = false;
    void query({ type: "delegations" }).then(
      (result) => {
        if (!disposed && result.type === "delegations") setRecords(result.records);
      },
      () => undefined,
    );
    return () => {
      disposed = true;
    };
  }, [query, tick]);
  return records;
}
