/**
 * Train → "Raw text" data kind for continued pretraining (row 2801, specs/train-continued-pretraining-row2801.md):
 * a folder or file of UTF-8 text, a replay share and file that mix general text back in, and the held-out share.
 * Choosing the kind switches the form to plain SFT without packing; the schema and the worker repeat every check.
 */
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { HyperparameterForm } from "./trainShared.js";

type Patch = Partial<HyperparameterForm>;

/** Form changes that enter raw-text mode: SFT, LoRA, no packing, default shares. */
export const RAW_TEXT_ENTER: Patch = { method: "sft", fineTuneType: "lora", sequencePacking: false, maskPrompt: false, pretrainReplayShare: "0.2", pretrainReplayFile: "", pretrainHeldOutShare: "0.1" };
/** Form changes that leave raw-text mode. */
export const RAW_TEXT_LEAVE: Patch = { pretrainReplayShare: undefined, pretrainReplayFile: undefined, pretrainHeldOutShare: undefined };

export function TrainRawTextRow2801({ form, source, onSource, onChange, disabled }: { form: HyperparameterForm; source: string | null; onSource: (path: string) => void; onChange: (patch: Patch) => void; disabled?: boolean }) {
  const platform = usePlatform();
  const replay = Number(form.pretrainReplayShare ?? "0") > 0;
  return (
    <div className="space-y-2" data-testid="train-raw-text">
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Continue pretraining on raw text (books, code, documents). Text is cut into blocks of the maximum sequence length; a share of each set is held out, and replayed general text limits forgetting.
        Held-out loss on the new domain and the replay text is reported before and after.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="train-raw-choose" onClick={() => void platform.selectDirectory().then((path) => { if (path) onSource(path); })}>Choose text folder…</Button>
        {source ? <span className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="train-raw-source">{source}</span> : null}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" title="0 to 0.5: fraction of the training blocks that are replayed general text">
          Replay share
          <Input className="w-24" aria-label="Replay share" value={form.pretrainReplayShare ?? ""} onChange={(event) => onChange({ pretrainReplayShare: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle" title="0.05 to 0.5: fraction of blocks kept out of training">
          Held-out share
          <Input className="w-24" aria-label="Held-out share" value={form.pretrainHeldOutShare ?? ""} onChange={(event) => onChange({ pretrainHeldOutShare: event.target.value })} />
        </label>
        {replay ? (
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="train-raw-replay" onClick={() => void platform.selectFile().then((path) => { if (path) onChange({ pretrainReplayFile: path }); })}>Choose replay file…</Button>
            {form.pretrainReplayFile ? <span className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="train-raw-replay-file">{form.pretrainReplayFile}</span> : <span className="text-ui-xs text-destructive">A replay file is required when the share is above 0.</span>}
          </div>
        ) : null}
      </div>
    </div>
  );
}
