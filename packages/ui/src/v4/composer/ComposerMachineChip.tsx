// Composer machine chip (rows 3025 and 3065): with auto-balance on and two or more machines, a new-task draft shows which
// machine it will run on, chosen once from current CPU and memory and kept for the draft. The person can override it for
// this draft. If the resource checks fail or every machine is full they must choose. Hidden for an existing thread.
import { useCallback, useEffect, useState } from "react";
import { ServerIcon } from "lucide-react";
import { LOCAL_PLACEMENT_ID, type PeerEnvironmentsQueryResult, type PeerPlacementRow } from "@orvlet/shared/peer-environments";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { peerDraftKey, registerPeerDraftId, setPeerDraftEntry, takeCarriedPeerDraftId } from "@/v4/composer/peerDraftMachine.js";

const PLACEMENT_REFRESH_MS = 30_000;

export function ComposerMachineChip({ workspaceKey }: { workspaceKey: string }) {
  const platform = useOptionalPlatform();
  const key = peerDraftKey(workspaceKey);
  // One placement per new draft: a fresh id each time the composer opens, so an earlier draft's choice is never inherited,
  // except a worktree created from a draft, which continues that draft's placement (row 3065).
  const [draftId] = useState(() => {
    const id = takeCarriedPeerDraftId(key) ?? `${key}:${Math.random().toString(36).slice(2, 10)}`;
    registerPeerDraftId(key, id);
    return id;
  });
  const [rows, setRows] = useState<PeerPlacementRow[] | null>(null);
  const [chosen, setChosen] = useState<{ environmentId: string; source: "auto" | "manual" } | null>(null);
  const [open, setOpen] = useState(false);

  const apply = useCallback(
    (result: PeerEnvironmentsQueryResult | null) => {
      if (result?.type !== "placeDraft") return;
      const multi = result.autoBalance && result.rows.length >= 2;
      setRows(multi ? result.rows : null);
      setChosen(result.chosen);
      const name = result.chosen ? (result.rows.find((row) => row.environmentId === result.chosen!.environmentId)?.name ?? "That machine") : "";
      setPeerDraftEntry(key, multi ? { machine: result.chosen ? { environmentId: result.chosen.environmentId, name, source: result.chosen.source } : null, mustChoose: result.chosen === null && result.decision.kind === "manual" && true } : null);
    },
    [key],
  );

  // The composer may stay mounted while the workspace changes (a worktree opened from this draft): the draft keeps its id, so a
  // carried entry for the new key is consumed here and the id is recorded for the new key.
  useEffect(() => {
    takeCarriedPeerDraftId(key);
    registerPeerDraftId(key, draftId);
  }, [draftId, key]);

  useEffect(() => {
    const query = platform?.peerEnvironmentsQuery;
    if (!query) return undefined;
    let disposed = false;
    const look = () => {
      void query({ type: "placeDraft", draftId }).then(
        (result) => { if (!disposed) apply(result); },
        () => { if (!disposed) { setRows(null); setPeerDraftEntry(key, null); } },
      );
    };
    look();
    const timer = setInterval(look, PLACEMENT_REFRESH_MS);
    const dispose = platform?.onPeerEnvironmentsStateChanged?.(() => look());
    return () => {
      disposed = true;
      clearInterval(timer);
      dispose?.();
      setPeerDraftEntry(key, null);
    };
  }, [apply, draftId, key, platform]);

  if (!rows) return null;
  const label = chosen ? (rows.find((row) => row.environmentId === chosen.environmentId)?.name ?? "Machine") : "Choose a machine";
  const choose = (environmentId: string) => {
    setOpen(false);
    void platform?.peerEnvironmentsQuery?.({ type: "overrideDraft", draftId, environmentId }).then(apply, () => {});
  };
  return (
    <span className="relative inline-flex" data-testid="composer-machine">
      <button
        type="button"
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/60 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid="composer-machine-chip"
        data-machine={chosen?.environmentId ?? ""}
        data-source={chosen?.source ?? "none"}
        title="Which machine this new thread runs on"
        onClick={() => setOpen((value) => !value)}
      >
        <ServerIcon className="size-3" aria-hidden />
        <span>{label}{chosen?.source === "auto" ? " (auto)" : ""}</span>
      </button>
      {open ? (
        <ul role="listbox" className="absolute bottom-8 left-0 z-20 min-w-44 rounded-md border border-border bg-background p-1 shadow-md" data-testid="composer-machine-list">
          {rows.map((row) => (
            <li key={row.environmentId} role="option" aria-selected={row.environmentId === chosen?.environmentId}>
              <button
                type="button"
                disabled={!row.reachable}
                className="w-full rounded px-2 py-1 text-left text-ui-sm hover:bg-foreground/5 disabled:opacity-50"
                data-testid={`composer-machine-option-${row.environmentId === LOCAL_PLACEMENT_ID ? "local" : row.environmentId}`}
                onClick={() => choose(row.environmentId)}
              >
                {row.name}{row.reachable ? "" : " (not reachable)"}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </span>
  );
}
