import type { OrvletEngineStatus } from "@orvlet/shared";

export function EngineW4a8Receipt({ receipt }: {
  receipt?: NonNullable<OrvletEngineStatus["model"]>["w4a8Prefill"];
}) {
  if (!receipt?.optedIn) return null;
  const passed = receipt.gatePassed && receipt.active;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-ui-sm text-foreground-subtle">
      <span className="rounded-md bg-surface px-1.5 py-0.5 font-medium text-foreground" data-testid="engine-w4a8-receipt">
        {passed ? "W4A8 logit check passed" : "W4A8 fallback"}
      </span>
      {receipt.maxLogitDiff != null ? <span>Max logit difference {receipt.maxLogitDiff.toPrecision(3)}</span> : null}
      {receipt.top1Match != null ? <span>Top result {receipt.top1Match ? "matched" : "differed"}</span> : null}
      {receipt.fallbackReason ? <span>{receipt.fallbackReason}</span> : null}
    </div>
  );
}
