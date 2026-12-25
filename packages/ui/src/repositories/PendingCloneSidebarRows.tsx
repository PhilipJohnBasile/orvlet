// The projects list's rows for background clones (row 3037): a clone shows as a project at once.
import { Loader2Icon, TriangleAlertIcon } from "lucide-react";
import { useMemo } from "react";
import { usePendingCloneStore } from "@/store/pendingCloneStore.js";

export function PendingCloneSidebarRows() {
  // Select the stored list itself: a selector that builds a new array each call never settles in React.
  const all = usePendingCloneStore((state) => state.entries);
  const entries = useMemo(() => all.filter((entry) => entry.state !== "succeeded" || entry.delivery === "holding" || entry.delivery === "sending"), [all]);
  const show = usePendingCloneStore((state) => state.show);
  if (entries.length === 0) return null;
  return (
    <ul className="space-y-1 pb-2" aria-label="Projects being cloned" data-testid="pending-clone-rows">
      {entries.map((entry) => (
        <li key={entry.entryId}>
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-left text-ui-base text-foreground hover:bg-sidebar-accent"
            data-testid="pending-clone-row"
            data-clone-state={entry.state}
            onClick={() => show(entry.entryId)}
          >
            {entry.state === "running" ? <Loader2Icon aria-hidden="true" className="size-3.5 shrink-0 animate-spin" /> : <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            <span className="shrink-0 text-ui-xs text-foreground-subtle">{entry.state === "running" ? (entry.percent === null ? "Cloning…" : `Cloning ${entry.percent}%`) : entry.state === "failed" ? "Clone failed" : entry.state === "cancelled" ? "Cancelled" : "Opening…"}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
