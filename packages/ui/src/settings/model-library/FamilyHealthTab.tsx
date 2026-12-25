/**
 * Settings → Model library → Family health (specs/model-family-health-board-row2918.md, row 2918): one page with every model
 * family, its newest trending checkpoints, what works (chat, streaming, tools, reasoning, vision, context), the latest measured
 * speed against each competing engine on this Mac, and any regression since the previous run. It is rebuilt from the files in the
 * board's feed folder each time it opens: the daily trending check's snapshots and the per-family and comparator receipts.
 */
import { useCallback, useEffect, useState } from "react";
import { CheckIcon, Loader2Icon, XIcon } from "lucide-react";
import type { FamilyHealth, FamilyHealthBoard, FamilyWorks } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";

type Report = { folder: string; imported?: readonly string[]; refused?: readonly { path: string; reason: string }[] };

function Mark({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={ok ? "text-foreground" : "text-destructive"} title={`${label}: ${ok ? "works" : "failed"}`}>
      {ok ? <CheckIcon className="inline size-3" aria-hidden="true" /> : <XIcon className="inline size-3" aria-hidden="true" />} {label}
    </span>
  );
}

function WorksRow({ works }: { works: FamilyWorks }) {
  return (
    <li className="space-y-0.5" data-testid="family-health-works">
      <div className="text-foreground">{works.checkpoint}{works.mtp ? " (with MTP)" : ""} <span className="text-foreground-subtle">· {works.generatedAt.slice(0, 10)}{works.chip ? ` · ${works.chip}` : ""}</span></div>
      <div className="flex flex-wrap gap-x-3 text-foreground-subtle">
        <Mark ok={works.chat} label="Chat template" />
        <Mark ok={works.stream} label="Streaming" />
        <Mark ok={works.tools} label="Tools" />
        <span>{works.reasoning ? "Reasoning" : "No reasoning mode"}</span>
        <span>{works.vision ? "Vision" : "Text only"}</span>
        {works.contextTokens ? <span>Context {works.contextTokens.toLocaleString("en-US")} tokens</span> : null}
        {works.decodeTps !== undefined ? <span>{works.decodeTps.toFixed(1)} tok/s decode</span> : null}
      </div>
    </li>
  );
}

function FamilyCard({ family }: { family: FamilyHealth }) {
  return (
    <section className="space-y-1.5 rounded border border-border p-3 text-ui-xs" data-testid="family-health-family" data-family={family.family} data-regressions={family.regressions.length}>
      <h3 className="text-ui-sm font-medium text-foreground">{family.family}{family.regressions.length > 0 ? <span className="ml-2 text-destructive" data-testid="family-health-regressed">Regression</span> : null}</h3>
      {family.checkpoints.length > 0 ? (
        <div>
          <div className="text-foreground-subtle">Newest checkpoints</div>
          <ul className="space-y-0.5">
            {family.checkpoints.map((item) => (
              <li key={item.repo} data-testid="family-health-checkpoint" data-supported={String(item.supported)}>
                <span className="text-foreground">{item.repo}</span>{" "}
                <span className="text-foreground-subtle">
                  · trending #{item.rank}{item.parametersB ? ` · ${item.parametersB} B` : ""} · {item.formats.join("/")} · {item.supported === undefined ? "support unknown" : item.supported ? "Engine supports it" : "Engine does not support it yet"}{item.newSincePrevious ? " · new" : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {family.works.length > 0 ? <ul className="space-y-1">{family.works.map((works) => <WorksRow key={`${works.checkpoint}-${works.generatedAt}-${works.mtp}`} works={works} />)}</ul> : <div className="text-foreground-subtle">No family receipt yet: nothing has been run on this family here.</div>}
      {family.speed.map((speed) => (
        <div key={speed.cell} data-testid="family-health-speed">
          <div className="text-foreground-subtle">Speed on this Mac · {speed.model} · {speed.measuredAt.slice(0, 10)}</div>
          <div className="text-foreground">{speed.orvlet.lane} {speed.orvlet.decodeTps.toFixed(0)} tok/s</div>
          <ul className="flex flex-wrap gap-x-3 text-foreground-subtle">
            {speed.versus.map((row) => <li key={row.engine}>{row.engine} {row.decodeTps.toFixed(0)} tok/s ({row.ratio.toFixed(2)}× ours{row.ratio < 1 ? ", ahead" : ""})</li>)}
          </ul>
        </div>
      ))}
      {family.regressions.map((item) => <div key={item.detail} role="status" className="text-destructive" data-testid="family-health-regression">{item.detail}</div>)}
    </section>
  );
}

export function FamilyHealthTab({ active }: { active: boolean }) {
  const platform = usePlatform();
  const [board, setBoard] = useState<FamilyHealthBoard | undefined>(undefined);
  const [report, setReport] = useState<Report | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (request: { op: "familyHealthBoard" } | { op: "importFamilyHealthFiles"; paths: string[] }) => {
    if (!platform.trainAndExport) throw new Error("The family health board runs only in the Orvlet desktop app on a Mac.");
    const result = await platform.trainAndExport(request);
    if (!result.ok || !result.familyHealth) throw new Error(result.error ?? "The board could not be read.");
    setBoard(result.familyHealth.board);
    setReport({ folder: result.familyHealth.folder, ...(result.familyHealth.imported ? { imported: result.familyHealth.imported } : {}), ...(result.familyHealth.refused ? { refused: result.familyHealth.refused } : {}) });
  }, [platform]);
  useEffect(() => { if (active) void load({ op: "familyHealthBoard" }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))); }, [active, load]);
  const importFiles = async () => {
    setBusy(true);
    setError(null);
    try {
      const paths = platform.selectFiles ? await platform.selectFiles() : [await platform.selectFile()].filter((value): value is string => Boolean(value));
      if (paths.length > 0) await load({ op: "importFamilyHealthFiles", paths });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3" data-testid="family-health">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-ui-xs text-foreground-subtle">Every model family with its newest checkpoints, what works, the latest speed against other engines on this Mac, and what got worse since the previous run. It is built from the daily trending snapshots and the family and comparator receipts in your family-health folder.</p>
        <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="family-health-import" onClick={() => void importFiles()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Add snapshots or receipts…
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="family-health-refresh" onClick={() => void load({ op: "familyHealthBoard" }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))}>Refresh</Button>
      </div>
      {board ? (
        <div className="text-ui-xs text-foreground-subtle" data-testid="family-health-summary" data-families={board.families.length} data-regressions={board.regressions.length}>
          {board.families.length} families · trending {board.trendingDates.length > 0 ? board.trendingDates.join(" and ") : "none yet"} · {board.receiptCount} family receipts · {board.comparatorCount} comparator receipts · {board.regressions.length} regressions
        </div>
      ) : null}
      {report?.imported && report.imported.length > 0 ? <p className="text-ui-xs text-foreground" data-testid="family-health-imported">Added: {report.imported.join(", ")}</p> : null}
      {report?.refused?.map((item) => <p key={item.path} role="alert" className="text-ui-xs text-destructive" data-testid="family-health-refused">{item.path.split("/").at(-1)}: {item.reason}</p>)}
      {board?.regressions.length ? (
        <div className="space-y-0.5 rounded border border-destructive/40 p-2 text-ui-xs text-destructive" data-testid="family-health-regressions">
          <div className="font-medium">Regressions since the previous run</div>
          {board.regressions.map((item) => <div key={item.detail}>{item.family}: {item.detail}</div>)}
        </div>
      ) : null}
      {board && board.families.length === 0 ? <p className="text-ui-sm text-foreground-subtle" data-testid="family-health-empty">Nothing here yet. Add a trending snapshot (from scripts/trending-model-families.mjs) or a family receipt to start the board.{report ? ` Folder: ${report.folder}` : ""}</p> : null}
      <div className="space-y-2">{board?.families.map((family) => <FamilyCard key={family.family} family={family} />)}</div>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
