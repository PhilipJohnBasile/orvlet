// The environment list at the top of the remote connection dialog (specs/remote-environments-dialog.md,
// row 2568): saved SSH hosts, WSL distributions and tunnels with each one's connection state, plus a
// connect button that attaches a session. The list is presentation only; the dialog owns connections.
import { useMemo, useState } from "react";
import type { SSHConfigAliasOption, WSLDistro, RemoteWorkspaceSessionEntry } from "@orvlet/shared";
import { LoaderIcon, MonitorCogIcon, SearchIcon, ServerIcon, WaypointsIcon } from "lucide-react";
import { Input } from "@/components/ui/input.js";
import { cn } from "@/components/lib/utils.js";
import {
  buildRemoteEnvironmentList,
  filterRemoteEnvironments,
  remoteEnvironmentStateLabel,
  type RemoteEnvironmentEntry,
  type RemoteEnvironmentKind,
} from "@/remote-environment/remoteEnvironmentModel.js";

const KIND_ORDER: RemoteEnvironmentKind[] = ["ssh", "wsl", "tunnel"];

const KIND_LABEL: Record<RemoteEnvironmentKind, string> = {
  ssh: "SSH",
  wsl: "WSL",
  tunnel: "Tunnels",
};

function KindIcon({ kind }: { kind: RemoteEnvironmentKind }) {
  if (kind === "wsl") return <MonitorCogIcon className="size-4" />;
  if (kind === "tunnel") return <WaypointsIcon className="size-4" />;
  return <ServerIcon className="size-4" />;
}

function StateBadge({ state }: { state: RemoteEnvironmentEntry["state"] }) {
  const tone =
    state === "connected"
      ? "bg-[var(--color-success)]/15 text-[var(--color-success)]"
      : state === "failed"
        ? "bg-destructive/15 text-destructive"
        : state === "stopped"
          ? "bg-muted text-foreground-subtle"
          : "bg-muted text-foreground-subtle";
  return (
    <span
      className={cn("shrink-0 rounded-full px-2 py-0.5 text-ui-xs font-medium", tone)}
      data-environment-state={state}
    >
      {remoteEnvironmentStateLabel(state)}
    </span>
  );
}

export function RemoteEnvironmentList({
  aliases,
  distros,
  sessions,
  activeKeys,
  loading,
  error,
  onOpen,
  disabled = false,
}: {
  aliases: readonly SSHConfigAliasOption[];
  distros: readonly WSLDistro[];
  sessions: readonly RemoteWorkspaceSessionEntry[];
  activeKeys: ReadonlySet<string>;
  loading: boolean;
  error?: string;
  onOpen: (entry: RemoteEnvironmentEntry) => void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const entries = useMemo(
    () => buildRemoteEnvironmentList({ aliases, distros, sessions, activeKeys }),
    [activeKeys, aliases, distros, sessions],
  );
  const shown = useMemo(() => filterRemoteEnvironments(entries, query), [entries, query]);
  const groups = KIND_ORDER.map((kind) => ({ kind, entries: shown.filter((entry) => entry.kind === kind) }));

  return (
    <section className="flex min-h-0 flex-col gap-3" aria-label="Saved remote environments" data-testid="remote-environment-list">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-ui-base font-medium">Environments</h3>
        <span className="text-ui-sm text-foreground-subtle">
          {entries.filter((entry) => entry.state === "connected").length} connected
        </span>
      </div>
      <div className="relative">
        <SearchIcon aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle" />
        <Input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search SSH hosts, WSL distributions and tunnels"
          aria-label="Search remote environments"
          className="h-9 pl-9"
          data-testid="remote-environment-search"
        />
      </div>
      {loading ? (
        <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle" role="status">
          <LoaderIcon className="size-3.5 animate-spin" /> Reading environments…
        </p>
      ) : null}
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      {entries.length === 0 && !loading ? (
        <p className="text-ui-sm text-foreground-subtle">
          No saved SSH, WSL or tunnel environments yet. Connect once below and it is listed here with its state.
        </p>
      ) : null}
      <div className="max-h-[16rem] min-h-0 space-y-4 overflow-y-auto pr-1">
        {groups.map((group) => (
          <div key={group.kind} className="space-y-1.5" data-testid={`remote-environment-group-${group.kind}`}>
            <h4 className="text-ui-sm font-medium text-foreground-subtle">
              {KIND_LABEL[group.kind]}
            </h4>
            <ul className="space-y-1">
              {group.entries.map((entry) => (
                <li key={entry.id}>
                  <button
                    type="button"
                    disabled={disabled}
                    data-testid={`remote-environment-row-${group.kind}`}
                    data-environment-id={entry.id}
                    onClick={() => onOpen(entry)}
                    className="flex w-full items-center gap-3 rounded-lg border border-[var(--color-border)] px-3 py-2 text-left transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                  >
                    <span className="text-foreground-subtle">
                      <KindIcon kind={entry.kind} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui-base">{entry.name}</span>
                      <span className="block truncate text-ui-xs text-foreground-subtle">{entry.detail}</span>
                    </span>
                    <StateBadge state={entry.state} />
                  </button>
                </li>
              ))}
            </ul>
            {group.entries.length === 0 && !query.trim() ? (
              <p className="px-1 text-ui-sm text-foreground-subtle" data-testid={`remote-environment-empty-${group.kind}`}>
                {group.kind === "wsl"
                  ? "No WSL distributions on this platform. WSL environments are listed on Windows."
                  : group.kind === "tunnel"
                    ? "No tunnel environments. An SSH alias with ProxyJump, or a stored workspace reached through jump hosts, is listed here."
                    : "No saved SSH hosts. Add one to ~/.ssh/config or connect once below."}
              </p>
            ) : null}
          </div>
        ))}
        {groupedEmptyNote(groups.length, query)}
      </div>
    </section>
  );
}

function groupedEmptyNote(groupCount: number, query: string) {
  if (groupCount > 0 || !query.trim()) return null;
  return <p className="text-ui-sm text-foreground-subtle">No environment matches “{query.trim()}”.</p>;
}
