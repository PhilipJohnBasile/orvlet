// Settings → Audit log → Activity ledger (specs/activity-ledger.md, row 2784): what agents did on this Mac, searchable,
// with a signed export. Read from the Local Host through its service; nothing leaves this Mac.
import { useCallback, useEffect, useState } from "react";
import type { ActivityEntry, ActivityKind } from "@orvlet/shared/activityLedger";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const KINDS: ReadonlyArray<ActivityKind | "all"> = ["all", "file", "page", "app", "message", "command"];

export function ActivityLedgerPanel() {
  const service = useOptionalBaseWorkspaceServices()?.activityLedgerService ?? null;
  const platform = useOptionalPlatform();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<ActivityKind | "all">("all");
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [total, setTotal] = useState(0);
  const query = { ...(text.trim() ? { text } : {}), ...(kind === "all" ? {} : { kind }) };

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const result = await service.listActivity({ ...(text.trim() ? { text } : {}), ...(kind === "all" ? {} : { kind }), limit: 200 });
      setEntries(result.entries);
      setTotal(result.total);
    } catch (error) {
      logger.warn("[activity-ledger] list failed", error);
    }
  }, [service, text, kind]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const exportSigned = async () => {
    if (!service) return;
    try {
      const signed = await service.exportActivity(query);
      const payload = new TextEncoder().encode(`${JSON.stringify({ format: "orvlet-activity-ledger-export", ...signed }, null, 2)}\n`);
      const name = `orvlet-activity-ledger-${new Date().toISOString().slice(0, 10)}.json`;
      if (platform?.saveFile) {
        const result = await platform.saveFile({ data: payload.buffer as ArrayBuffer, suggestedName: name });
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error || "The file could not be saved.");
        toast(`Saved ${signed.count} entries, signed with key ${signed.keyId}`);
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  if (!service) return null;
  return (
    <SettingsSubsection title="Activity ledger" description="Files changed, pages visited, apps controlled and messages drafted by agents on this Mac. Message text is never kept. Stored only here; exports are signed with this Mac's audit key.">
      <div className="space-y-2 px-4 py-3" data-testid="activity-ledger">
        <div className="flex flex-wrap items-center gap-2">
          <Input size="lg" className="w-64" placeholder="Search the ledger" value={text} onChange={(event) => setText(event.target.value)} aria-label="Search the activity ledger" data-testid="activity-ledger-search" />
          {KINDS.map((candidate) => (
            <Button key={candidate} type="button" size="sm" variant={kind === candidate ? "secondary" : "outline"} aria-pressed={kind === candidate} data-testid={`activity-ledger-kind-${candidate}`} onClick={() => setKind(candidate)}>
              {candidate === "all" ? "All" : candidate}
            </Button>
          ))}
          <Button type="button" size="sm" variant="outline" data-testid="activity-ledger-export" onClick={() => void exportSigned()}>
            Export signed
          </Button>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="activity-ledger-count">{`${total} ${total === 1 ? "entry" : "entries"}`}</p>
        <ul className="max-h-80 space-y-1 overflow-auto text-ui-sm">
          {entries.map((entry) => (
            <li key={entry.id} className="flex items-center gap-2 border-t border-border/50 py-1" data-testid="activity-ledger-entry" data-kind={entry.kind}>
              <span className="shrink-0 rounded bg-tag px-1.5 text-ui-xs">{entry.kind}</span>
              <span className="min-w-0 flex-1 truncate" title={entry.undo.note}>{entry.summary}</span>
              <span className="shrink-0 text-foreground-subtle">{new Date(entry.at).toLocaleString()}</span>
              <span className="shrink-0 text-foreground-subtle" data-testid="activity-ledger-undo-note">{entry.undo.kind === "checkpoint" ? "Undo: task checkpoints" : "No undo"}</span>
              <Button type="button" size="xs" variant="ghost" onClick={() => void service.forgetActivity({ entryId: entry.id }).then(refresh)}>
                Forget
              </Button>
            </li>
          ))}
        </ul>
      </div>
    </SettingsSubsection>
  );
}
