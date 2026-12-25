// Speculative decoding on the Engine page (specs/orvlet-engine.md, "Engine page"): what proposes
// tokens for the loaded model (a draft model, the model's own MTP head, or a GGUF self-speculation
// strategy; specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md) and the acceptance rate
// the engine reports for it. The engine keeps a running total only, so there is no per-request figure.
import type { OrvletEngineStatus } from "@orvlet/shared";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export interface SpeculativeView {
  /** What proposes: a draft model's id, "native MTP" or a self-speculation strategy. */
  kind: "draft" | "mtp" | "self";
  draftModel: string;
  /** Candidates per verification step: draft tokens or the MTP depth (null when not fixed). */
  draftTokens: number | null;
  /** 0..1, or null before the first speculative request. */
  acceptance: number | null;
}

export function speculativeView(status: OrvletEngineStatus | null | undefined): SpeculativeView | null {
  const model = status?.model;
  const share = (value: number | null | undefined) => (typeof value === "number" ? value : null);
  if (model?.draftModel) {
    return { kind: "draft", draftModel: model.draftModel, draftTokens: model.draftTokens ?? null,
      acceptance: share(model.draftAcceptance) };
  }
  if (typeof model?.mtpDepth === "number") {
    return { kind: "mtp", draftModel: "the model's own MTP head", draftTokens: model.mtpDepth,
      acceptance: share(model.mtpAcceptance) };
  }
  if (model?.selfSpeculation) {
    return { kind: "self", draftModel: `self-speculation ${model.selfSpeculation}`, draftTokens: null,
      acceptance: share(model.selfSpeculationAcceptance) };
  }
  return null;
}

function proposer(view: SpeculativeView): string {
  const tokens = view.draftTokens !== null
    ? ` proposes ${view.draftTokens === 1 ? "1 token" : `up to ${view.draftTokens} tokens`} per verification step`
    : " proposes tokens already seen in the conversation";
  if (view.kind === "draft") {
    return `Draft ${view.draftModel}${view.draftTokens !== null ? ` proposes ${view.draftTokens} ${view.draftTokens === 1 ? "token" : "tokens"} per verification step` : ""}`;
  }
  return view.kind === "mtp" ? `Native MTP: ${view.draftModel}${tokens}` : `GGUF ${view.draftModel}${tokens}`;
}

type DSparkSummary = NonNullable<NonNullable<OrvletEngineStatus["model"]>["dspark"]>;

/** DSpark's confidence-scheduled blocks: accepted and scheduled tokens per round and acceptance by position. */
export function dsparkLine(summary: DSparkSummary): string {
  const positions = summary.positionAcceptance.map((value) => `${Math.round(value * 100)}%`).join(" / ");
  return `DSpark: ${summary.meanAcceptedLength.toFixed(2)} of ${summary.meanScheduledLength.toFixed(2)} scheduled tokens accepted per round `
    + `(confidence predicted ${summary.meanPredictedAccepted.toFixed(2)}), ${summary.tokensPerTargetCall.toFixed(2)} tokens per verification`
    + (positions ? `; by position ${positions}` : "") + ".";
}

export function EngineSpeculativeCard({ status }: { status: OrvletEngineStatus | null | undefined }) {
  const view = speculativeView(status);
  if (!view) return null;
  const percent = view.acceptance === null ? null : Math.round(view.acceptance * 100);
  const source = view.kind === "draft" ? "the draft was loaded" : "the model was loaded";
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="engine-monitor-speculative">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-base font-medium text-foreground">Speculative decoding</span>
          <span className="text-ui-sm text-foreground-subtle">{proposer(view)}</span>
        </div>
        <div className="flex items-center gap-3">
          <div
            className="h-2 flex-1 overflow-hidden rounded-sm bg-surface"
            role="meter"
            aria-label="Draft tokens accepted"
            aria-valuemin={0}
            aria-valuemax={100}
            {...(percent !== null ? { "aria-valuenow": percent } : {})}
          >
            <div className="h-full bg-primary" style={{ width: `${percent ?? 0}%` }} />
          </div>
          <span className="w-16 text-right text-ui-base tabular-nums text-foreground" data-testid="engine-monitor-acceptance">
            {percent === null ? "—" : `${percent}%`}
          </span>
        </div>
        {status?.model?.dspark && status.model.dspark.rounds > 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="engine-monitor-dspark">
            {dsparkLine(status.model.dspark)}
          </p>
        ) : null}
        <p className="text-ui-xs text-foreground-subtle">
          {percent === null
            ? `No speculative request yet since ${source}.`
            : `Share of proposed tokens the loaded model accepted since ${source} (the engine's running total). The model checks every proposed token.`}
        </p>
      </div>
    </SettingsGroupCard>
  );
}
