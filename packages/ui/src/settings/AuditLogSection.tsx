// Settings → Audit log (specs/audit-log.md): the tamper-evident log of tool approvals and executions
// of this Mac and of every remote host open in this window, each read from the machine that
// recorded it, with a shared filter, verification per host and a JSON export of what is shown.
import { useCallback, useEffect, useMemo, useState } from "react";
import { auditCoverageGaps, type AuditListResult, type AuditLogEntry, type AuditVerifyResultWire } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { ActivityLedgerPanel } from "@/settings/ActivityLedgerPanel.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";

export interface AuditLogHost {
  key: string;
  label: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/** One reader per machine: this Mac through a local project, each remote connection through one of its projects. */
/** The result line of Verify (specs/audit-log.md). */
export function auditVerifyMessage(verify: AuditVerifyResultWire): string {
  if (!verify.ok) {
    const count = verify.problemCount ?? 0;
    return `Does not verify at entry ${verify.firstInvalidSeq ?? "?"}: ${verify.problem ?? "unknown problem"}${count > 1 ? ` (${count} problems in all)` : ""}`;
  }
  if (verify.checked === 0 && verify.anchoredSeq === undefined) return "The log is empty.";
  if (!verify.keyId) {
    return `The hash chain is intact (${verify.checked} entries), but this host has no signing key, so the entries could not be checked.`;
  }
  const anchored =
    verify.anchoredSeq !== undefined
      ? ` Matches this host's record of entry ${verify.anchoredSeq}.`
      : " This host has no record of the newest entry yet.";
  const keys = verify.retiredKeys?.length
    ? `this host's keys (newest ${verify.keyId}, ${verify.retiredKeys.length} retired)`
    : `key ${verify.keyId}`;
  return `Verified: ${verify.checked} entries, all signed with ${keys}.${anchored}`;
}

/**
 * The problems after the first one (specs/audit-log.md): verification reports every problem, so
 * one unsigned entry cannot hide a later change. The last line counts problems not listed.
 */
export function auditVerifyLaterProblems(verify: AuditVerifyResultWire): string[] {
  if (verify.ok) return [];
  const lines = (verify.problems ?? []).slice(1).map((item) => `Entry ${item.seq}: ${item.problem}`);
  const unlisted = (verify.problemCount ?? 0) - (verify.problems?.length ?? 0);
  if (unlisted > 0) lines.push(`…and ${unlisted} more problems.`);
  return lines;
}

/** How this host signs new entries (specs/audit-log-secure-enclave-v153.md); never silent about a fallback. */
export function auditSigningStatus(state: {
  keyId?: string;
  signingBackend?: AuditListResult["signingBackend"];
  signingNotice?: string;
}): string {
  if (!state.keyId) return "Entries are chained but not signed on this host.";
  if (state.signingBackend === "secure-enclave-p256") {
    return state.signingNotice
      ? `Secure Enclave key ${state.keyId}: ${state.signingNotice}`
      : `Signed with Secure Enclave key ${state.keyId} (hardware, cannot be exported).`;
  }
  if (state.signingBackend === "software-ed25519") {
    return `Signed with software key ${state.keyId} (not hardware-backed)${state.signingNotice ? `: ${state.signingNotice}` : "."}`;
  }
  return `Signed with key ${state.keyId}`;
}

export function auditLogHosts(tabs: readonly WorkspaceTabState[]): AuditLogHost[] {
  const hosts = new Map<string, AuditLogHost>();
  for (const tab of tabs) {
    if (!tab.workspacePath) continue;
    const key = tab.remoteSessionId ? `remote:${tab.remoteSessionId}` : "local";
    if (hosts.has(key)) continue;
    const remoteLabel =
      tab.remoteTarget?.kind === "ssh"
        ? tab.remoteTarget.host
        : tab.remoteTarget?.kind === "docker"
          ? tab.remoteTarget.container
          : tab.remoteTarget?.kind === "wsl"
            ? (tab.remoteTarget.distro ?? "WSL")
            : "";
    hosts.set(key, {
      key,
      label: tab.remoteSessionId ? `Remote: ${remoteLabel || tab.label || tab.workspacePath}` : "This Mac",
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    });
  }
  return [...hosts.values()].sort((a, b) => (a.key === "local" ? -1 : b.key === "local" ? 1 : a.label.localeCompare(b.label)));
}

export interface AuditLogFilter {
  text: string;
  outcome: "all" | AuditLogEntry["outcome"];
}

export function filterAuditEntries(entries: readonly AuditLogEntry[], filter: AuditLogFilter): AuditLogEntry[] {
  const text = filter.text.trim().toLowerCase();
  return entries.filter(
    (entry) =>
      (filter.outcome === "all" || entry.outcome === filter.outcome) &&
      (!text ||
        entry.toolName.toLowerCase().includes(text) ||
        (entry.workspaceIdentity ?? "").toLowerCase().includes(text) ||
        entry.sessionId.toLowerCase().includes(text)),
  );
}

type HostState = {
  entries: AuditLogEntry[];
  keyId?: string;
  publicKey?: string;
  signingBackend?: AuditListResult["signingBackend"];
  signingNotice?: string;
  retiredKeys?: AuditListResult["retiredKeys"];
  error?: string;
};

function AuditLogHostPanel({
  host,
  filter,
  onLoaded,
}: {
  host: AuditLogHost;
  filter: AuditLogFilter;
  onLoaded: (key: string, state: HostState) => void;
}) {
  const resolution = useWorkspaceServicesResolution(host.workspacePath, host.remoteSessionId, host.workspaceIdentity);
  const agent = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? host.remoteSessionId;
  const [state, setState] = useState<HostState | null>(null);
  const [verify, setVerify] = useState<AuditVerifyResultWire | null>(null);
  const target = useMemo(
    () => ({
      workspacePath: host.workspacePath,
      ...(host.workspaceIdentity ? { workspaceIdentity: host.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [host.workspaceIdentity, host.workspacePath, remoteSessionId],
  );

  const load = useCallback(async () => {
    if (!resolution.rpcReady) return;
    try {
      const result: AuditListResult = await agent.listAuditLog({ ...target, limit: 500 });
      const next: HostState = {
        entries: result.entries,
        ...(result.keyId ? { keyId: result.keyId } : {}),
        ...(result.publicKey ? { publicKey: result.publicKey } : {}),
        ...(result.signingBackend ? { signingBackend: result.signingBackend } : {}),
        ...(result.signingNotice ? { signingNotice: result.signingNotice } : {}),
        ...(result.retiredKeys?.length ? { retiredKeys: result.retiredKeys } : {}),
      };
      setState(next);
      onLoaded(host.key, next);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[audit-log] reading the audit log failed", { host: host.key, error });
      setState({ entries: [], error });
      onLoaded(host.key, { entries: [], error });
    }
  }, [agent, host.key, onLoaded, resolution.rpcReady, target]);

  useEffect(() => {
    void load();
  }, [load]);

  const runVerify = useCallback(async () => {
    try {
      setVerify(await agent.verifyAuditLog(target));
    } catch (cause) {
      setVerify({ ok: false, checked: 0, signed: 0, unsigned: 0, unverifiedSignatures: 0, problem: cause instanceof Error ? cause.message : String(cause) });
    }
  }, [agent, target]);

  const shown = state ? filterAuditEntries(state.entries, filter) : [];
  const gaps = state
    ? auditCoverageGaps({
        entries: state.entries,
        ...(state.keyId ? { keyId: state.keyId } : {}),
        ...(state.error ? { error: state.error } : {}),
      })
    : [];
  return (
    <SettingsSubsection title={host.label}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          Refresh
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => void runVerify()} data-testid="audit-log-verify">
          Verify
        </Button>
        {state?.publicKey ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void navigator.clipboard?.writeText(state.publicKey ?? "");
              toast("Public key copied. Use it with orvlet audit verify --public-key.");
            }}
          >
            Copy public key
          </Button>
        ) : null}
        <span className="min-w-0 text-ui-sm text-foreground-subtle sm:ml-auto">
          {state ? auditSigningStatus(state) : "Entries are chained but not signed on this host."}
        </span>
      </div>
      {verify ? (
        <p className="px-4 pb-3 text-ui-sm" data-testid="audit-log-verify-result">
          {auditVerifyMessage(verify)}
        </p>
      ) : null}
      {verify && auditVerifyLaterProblems(verify).length > 0 ? (
        <div className="px-4 pb-3 text-ui-sm" data-testid="audit-log-verify-problems">
          <p className="text-foreground-subtle">Later problems:</p>
          <ul className="max-h-40 list-disc overflow-auto pl-5">
            {auditVerifyLaterProblems(verify).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {state?.error ? <p className="px-4 pb-2 text-ui-sm text-foreground-subtle">{state.error}</p> : null}
      {state ? (
        <div className="px-4 pb-2" data-testid="audit-log-coverage">
          <p className="text-ui-sm font-medium text-foreground">Coverage gaps</p>
          {gaps.length > 0 ? (
            <ul className="mt-1 list-disc pl-5 text-ui-sm text-foreground-subtle">
              {gaps.map((gap) => (
                <li key={`${gap.kind}-${gap.seq ?? ""}`} data-testid="audit-log-gap" data-kind={gap.kind}>
                  {gap.text}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-ui-sm text-foreground-subtle">No gaps found in this host&apos;s log.</p>
          )}
        </div>
      ) : null}
      <div className="max-h-96 overflow-auto px-4 pb-3">
        <table className="w-full text-left text-ui-sm" data-testid="audit-log-table">
          <thead className="text-foreground-subtle">
            <tr>
              <th className="py-1 pr-3 font-medium">#</th>
              <th className="py-1 pr-3 font-medium">Time</th>
              <th className="py-1 pr-3 font-medium">Tool</th>
              <th className="py-1 pr-3 font-medium">Event</th>
              <th className="py-1 pr-3 font-medium">Project</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((entry) => (
              <tr key={entry.seq} className="border-t border-border/50" data-testid="audit-log-row">
                <td className="py-1 pr-3 tabular-nums">{entry.seq}</td>
                <td className="py-1 pr-3 tabular-nums">{new Date(entry.time).toLocaleString()}</td>
                <td className="py-1 pr-3">{entry.toolName}</td>
                <td className="py-1 pr-3">{`${entry.kind === "approval" ? "Approval" : "Run"}: ${entry.outcome}`}</td>
                <td className="max-w-64 truncate py-1 pr-3" title={entry.workspaceIdentity}>
                  {entry.workspaceIdentity ?? entry.workspacePath ?? ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {state && shown.length === 0 ? <p className="py-2 text-ui-sm text-foreground-subtle">No entries.</p> : null}
      </div>
    </SettingsSubsection>
  );
}

export function AuditLogSection({ workspaceTabs }: { workspaceTabs: readonly WorkspaceTabState[] }) {
  const platform = useOptionalPlatform();
  const hosts = useMemo(() => auditLogHosts(workspaceTabs), [workspaceTabs]);
  const [filter, setFilter] = useState<AuditLogFilter>({ text: "", outcome: "all" });
  const [loaded, setLoaded] = useState<Record<string, HostState>>({});
  const onLoaded = useCallback((key: string, state: HostState) => {
    setLoaded((previous) => ({ ...previous, [key]: state }));
  }, []);

  const exportShown = useCallback(async () => {
    const payload = hosts.map((host) => ({
      host: host.label,
      ...(host.remoteSessionId ? { remoteSessionId: host.remoteSessionId } : {}),
      keyId: loaded[host.key]?.keyId ?? null,
      publicKey: loaded[host.key]?.publicKey ?? null,
      signingBackend: loaded[host.key]?.signingBackend ?? null,
      retiredKeys: loaded[host.key]?.retiredKeys ?? [],
      entries: filterAuditEntries(loaded[host.key]?.entries ?? [], filter),
    }));
    const data = new TextEncoder().encode(`${JSON.stringify({ exportedAt: new Date().toISOString(), hosts: payload }, null, 2)}\n`);
    const name = `orvlet-audit-log-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      if (platform?.saveFile) {
        const result = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName: name });
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error || "The file could not be saved.");
        toast(`Saved to ${result.path}`);
        return;
      }
      const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause));
    }
  }, [filter, hosts, loaded, platform]);

  return (
    <div className="space-y-4" data-testid="audit-log-section">
      <ActivityLedgerPanel />
      <p className="text-ui-base text-foreground-subtle">
        Every tool approval and tool run is recorded on the machine that ran it. Each entry carries the hash of the
        one before it and a signature by the Orvlet host&apos;s key (Secure Enclave P-256 when available, otherwise a software Ed25519 key), and the host keeps its own record of the
        newest entry, so a changed, unsigned or re-signed entry, or removed newest entries, fail verification. Only
        the tool, the outcome and a digest of the input are kept. It is not proof against a program running as you:
        such a program can delete the log, or put back an older copy of the log together with an older copy of
        Orvlet&apos;s credentials file (~/.orvlet/v2/credentials.json), which rolls the host&apos;s record back
        without being detected.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="lg"
          className="w-64"
          placeholder="Filter by tool, project or task"
          value={filter.text}
          onChange={(event) => setFilter((previous) => ({ ...previous, text: event.target.value }))}
          aria-label="Filter the audit log"
        />
        <Select
          value={filter.outcome}
          onValueChange={(value) => setFilter((previous) => ({ ...previous, outcome: value as AuditLogFilter["outcome"] }))}
        >
          <SelectTrigger size="lg" className="w-44" aria-label="Outcome">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All outcomes</SelectItem>
            <SelectItem value="allowed">Allowed</SelectItem>
            <SelectItem value="denied">Denied</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" size="sm" onClick={() => void exportShown()} disabled={hosts.length === 0}>
          Export shown entries
        </Button>
      </div>
      {hosts.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">Open a project to read the audit log of its machine.</p>
      ) : (
        hosts.map((host) => <AuditLogHostPanel key={host.key} host={host} filter={filter} onLoaded={onLoaded} />)
      )}
    </div>
  );
}
