import { AlertTriangleIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { PAGE_PROSE_CLASS, PageShell } from "@/components/ui/page-shell.js";

export function StudioUnavailableNotice({ onOpenModels }: { onOpenModels: () => void }) {
  return (
    <div className="flex min-h-0 flex-1" data-testid="studio">
      <main className="min-w-0 flex-1 overflow-y-auto" data-testid="studio-main">
        <PageShell width="wide" className="gap-5">
          <p className={`${PAGE_PROSE_CLASS} text-ui-base leading-6 text-foreground-subtle`}>
            Organize local scratch pretraining, LoRA fine-tuning, held-out evaluations, and adapter export on Apple Silicon.
          </p>
          <div
            role="status"
            data-testid="studio-unavailable-notice"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/72 bg-[color-mix(in_srgb,var(--color-card)_92%,var(--color-warning)_8%)] px-4 py-3 text-ui-sm text-foreground dark:border-warning/60 dark:bg-[color-mix(in_srgb,var(--color-card)_84%,var(--color-warning)_16%)]"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium text-foreground">
                  Training is unavailable in this session
                </p>
                <p className={`${PAGE_PROSE_CLASS} text-foreground-subtle`}>
                  Local model training requires the full Orvlet macOS desktop runtime. You can inspect local and cloud models in Models.
                </p>
              </div>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={onOpenModels}>
              Open Models
            </Button>
          </div>
        </PageShell>
      </main>
    </div>
  );
}

export function StudioErrorBanner({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-ui-sm text-destructive"
    >
      <span>{error}</span>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
