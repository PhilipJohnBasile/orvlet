import type { ArenaStanding, ArenaVoteRecord } from "@orvlet/shared/model-comparisons";
import { ModelMark } from "@/components/ui/ModelMark.js";
import {
  VERDICT_LABELS,
  comparisonModelLabel,
  type ComparisonModelChoice,
} from "@/settings/model-comparisons/modelComparisonsModel.js";

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** Local arena standings and vote history (specs/model-comparisons.md, "Leaderboard"). */
export function ArenaLeaderboard({
  standings,
  votes,
  choices,
  onOpenComparison,
}: {
  standings: readonly ArenaStanding[];
  votes: readonly ArenaVoteRecord[];
  choices: readonly ComparisonModelChoice[];
  onOpenComparison?: (comparisonId: string) => void;
}) {
  if (standings.length === 0) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-arena-leaderboard-empty="">
        No votes yet. Start a blind comparison and vote on its answers.
      </p>
    );
  }
  return (
    <div className="space-y-4" data-arena-leaderboard="">
      <table className="w-full border-collapse text-ui-sm">
        <thead className="text-foreground-subtle">
          <tr className="border-b border-border">
            <th className="px-2 py-1.5 text-left font-medium">Model</th>
            <th className="px-2 py-1.5 text-right font-medium">Rating</th>
            <th className="px-2 py-1.5 text-right font-medium">Votes</th>
            <th className="px-2 py-1.5 text-right font-medium">Wins</th>
            <th className="px-2 py-1.5 text-right font-medium">Losses</th>
            <th className="px-2 py-1.5 text-right font-medium">Ties</th>
            <th className="px-2 py-1.5 text-right font-medium">Win rate</th>
          </tr>
        </thead>
        <tbody>
          {standings.map((entry) => (
            <tr key={entry.model} className="border-b border-border last:border-b-0" data-arena-standing={entry.model}>
              <td className="px-2 py-1.5 text-foreground" title={entry.model}>
                <span className="flex min-w-0 items-center gap-2">
                  <ModelMark
                    label={entry.model.includes("/") ? entry.model.slice(entry.model.indexOf("/") + 1) : entry.model}
                    providerLabel={entry.model.includes("/") ? entry.model.slice(0, entry.model.indexOf("/")) : undefined}
                    className="size-4"
                  />
                  <span className="min-w-0 truncate">{comparisonModelLabel(entry.model, choices)}</span>
                </span>
              </td>
              <td className="px-2 py-1.5 text-right font-mono text-foreground">{Math.round(entry.rating)}</td>
              <td className="px-2 py-1.5 text-right font-mono">{entry.votes}</td>
              <td className="px-2 py-1.5 text-right font-mono">{entry.wins}</td>
              <td className="px-2 py-1.5 text-right font-mono">{entry.losses}</td>
              <td className="px-2 py-1.5 text-right font-mono">{entry.ties}</td>
              <td className="px-2 py-1.5 text-right font-mono">{Math.round(entry.winRate * 100)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-ui-xs text-foreground-subtlest">
        Elo from 1000 with K = 32, in vote order; a tie and "both are bad" count half for each model. Local only.
      </p>
      <div className="space-y-1">
        <div className="text-ui-sm font-medium text-foreground">History</div>
        <ul className="divide-y divide-border text-ui-sm">
          {votes.map((vote) => (
            <li key={`${vote.comparisonId}:${vote.turnId}`} className="flex items-center gap-2 py-1">
              <span className="w-40 shrink-0 text-foreground-subtle">{DATE_FORMAT.format(new Date(vote.votedAt))}</span>
              <span className="min-w-0 flex-1 truncate text-foreground">
                A: {comparisonModelLabel(vote.modelA, choices)} · B: {comparisonModelLabel(vote.modelB, choices)}
              </span>
              <span className="shrink-0 text-foreground-subtle">{VERDICT_LABELS[vote.verdict]}</span>
              {onOpenComparison ? (
                <button type="button" className="shrink-0 text-foreground-subtle underline" onClick={() => onOpenComparison(vote.comparisonId)}>
                  Open
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
