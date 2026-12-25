import type { CouncilChairStrategy } from "@orvlet/shared/model-comparisons";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
export interface CouncilChairModelChoice {
  id: string;
  label: string;
}

const labelClass = "grid min-w-0 gap-1 text-ui-base font-medium text-foreground";

export function CouncilChairScoringSection({
  choices,
  chairModel,
  chairStrategy,
  seatCount,
  useTarget,
  target,
  autoRunChair,
  disabled,
  onChairChange,
  onChairStrategyChange,
  onUseTargetChange,
  onTargetChange,
  onAutoRunChairChange,
}: {
  choices: readonly CouncilChairModelChoice[];
  chairModel: string;
  chairStrategy: CouncilChairStrategy;
  seatCount: number;
  useTarget: boolean;
  target: string;
  autoRunChair: boolean;
  disabled: boolean;
  onChairChange: (value: string) => void;
  onChairStrategyChange: (value: CouncilChairStrategy) => void;
  onUseTargetChange: (checked: boolean) => void;
  onTargetChange: (value: string) => void;
  onAutoRunChairChange: (checked: boolean) => void;
}) {
  return (
    <section aria-labelledby="council-chair-heading" className="space-y-1 border-t border-border pt-3 [@media(max-height:830px)]:pt-2">
      <h2 id="council-chair-heading" className="text-ui-lg font-medium text-foreground">Chair &amp; scoring</h2>
      <div className="grid gap-3 @2xl:grid-cols-2">
        <div className={labelClass}>
          <span>Chair model</span>
          <Select value={chairModel} disabled={disabled} onValueChange={onChairChange}>
            <SelectTrigger size="default" className="w-full" aria-label="Chair model" data-testid="council-chair-model">
              <SelectValue placeholder="Choose chair" />
            </SelectTrigger>
            <SelectContent>
              {choices.map((choice) => (
                <SelectItem key={choice.id} value={choice.id}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className={labelClass}>
          <span>Chair strategy</span>
          <Select
            value={chairStrategy}
            disabled={disabled}
            onValueChange={(value) => onChairStrategyChange(value as CouncilChairStrategy)}
          >
            <SelectTrigger size="default" className="w-full" aria-label="Chair strategy" data-testid="council-chair-strategy">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="single-pass">Single-pass synthesis</SelectItem>
              <SelectItem value="rtv-bracket">RTV tournament bracket</SelectItem>
            </SelectContent>
          </Select>
          {seatCount >= 4 && chairStrategy !== "rtv-bracket" ? (
            <span className="text-ui-xs font-normal text-foreground-subtle">
              RTV tournament bracket is recommended for 4+ seats with long responses.
            </span>
          ) : null}
        </div>
        <div className="col-span-full flex flex-wrap items-end gap-x-4 gap-y-2">
          <label className="flex min-h-7 items-center gap-2 text-ui-sm">
            <input type="checkbox" className="accent-primary focus-visible:outline-ring" checked={useTarget} onChange={(event) => onUseTargetChange(event.target.checked)} />
            Target score bar
          </label>
          {useTarget ? <Input type="number" aria-label="Target score" className="w-24 font-mono tabular-nums"
            min={1} max={10} step="any" value={target} onChange={(event) => onTargetChange(event.target.value)} /> : null}
          <label className="flex min-h-7 items-center gap-2 text-ui-sm">
            <input type="checkbox" className="accent-primary focus-visible:outline-ring" checked={autoRunChair} onChange={(event) => onAutoRunChairChange(event.target.checked)} />
            Run chair after delegates finish
          </label>
        </div>
      </div>
    </section>
  );
}
