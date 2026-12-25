// Usage of a room's bots (specs/bot-rooms.md, "Usage"): turns, last active, model and the other
// figures the rooms service could really read. A figure the data lacks reads "not available".
import { useEffect, useRef, useState } from "react";
import type { TeamRoomMemberUsage, TeamRoomUsage, TeamRoomView } from "@orvlet/services";

const NA = "not available";

export function formatUsageDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function UsageRow({ member }: { member: TeamRoomMemberUsage }) {
  const model = member.model ? (member.provider ? `${member.provider} / ${member.model}` : member.model) : NA;
  const facts: [string, string][] = [
    ["Turns", String(member.turns)],
    ["Last active", member.lastActiveAt ? new Date(member.lastActiveAt).toLocaleString() : NA],
    ["Model", model],
    ["Time working", member.workedMs !== undefined ? formatUsageDuration(member.workedMs) : NA],
    [
      "Tokens",
      member.totalTokens !== undefined
        ? `${member.totalTokens.toLocaleString()} (${(member.inputTokens ?? 0).toLocaleString()} in, ${(member.outputTokens ?? 0).toLocaleString()} out)`
        : NA,
    ],
    ["Context in use", member.contextTokens !== undefined ? `${member.contextTokens.toLocaleString()} tokens` : NA],
    ["Cost", member.cost ? `${member.cost.amount} ${member.cost.currency}` : NA],
  ];
  return (
    <li className="rounded-lg border border-border px-3 py-2" data-testid="room-usage-member">
      <span className="text-ui-base font-medium text-foreground">{member.name}</span>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 text-ui-sm text-foreground-subtle">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="min-w-0 truncate text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

export function RoomUsagePanel({ room, load }: { room: TeamRoomView; load: (roomId: string) => Promise<TeamRoomUsage> }) {
  const [usage, setUsage] = useState<TeamRoomUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const messageCount = room.messages.length;
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let cancelled = false;
    loadRef.current(room.id)
      .then((next) => {
        if (cancelled) return;
        setUsage(next);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [room.id, messageCount]);
  return (
    <section aria-label="Usage" data-testid="room-usage" className="flex min-w-0 flex-col gap-2">
      <h4 className="text-ui-sm font-medium text-foreground-subtle">Usage</h4>
      {error ? <p role="alert" className="text-ui-sm text-destructive">Could not read usage: {error}</p> : null}
      {usage ? (
        <>
          <p className="text-ui-sm text-foreground-subtle" data-testid="room-usage-total">
            Room total: {usage.total.turns} turn{usage.total.turns === 1 ? "" : "s"} · time working{" "}
            {usage.total.workedMs !== undefined ? formatUsageDuration(usage.total.workedMs) : NA} ·{" "}
            {usage.total.totalTokens !== undefined ? `${usage.total.totalTokens.toLocaleString()} tokens` : "tokens not available"}
          </p>
          <ul className="flex flex-col gap-2">
            {usage.members.map((member) => (
              <UsageRow key={member.profileId} member={member} />
            ))}
          </ul>
          <p className="text-ui-sm text-foreground-subtlest">
            Read from the room log, each bot&apos;s task and this Mac&apos;s local usage records. Nothing is estimated.
          </p>
        </>
      ) : null}
    </section>
  );
}
