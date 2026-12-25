import { useCallback } from "react";
import { Copy } from "lucide-react";
import { TID_WORKFLOW_DETAIL_SCRIPT } from "@orvlet/shared";
import { CodeBlock } from "@/components/ai-elements/code-block.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** Read-only script of a saved workflow on its detail page, with a copy button. */
export function SavedWorkflowScriptSection({ name, script }: { name: string; script: string }) {
  const { intl } = useOrvletIntl();
  const copyScript = useCallback(() => {
    void navigator.clipboard?.writeText(script).catch(() => undefined);
  }, [script]);
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
          {intl.formatMessage({ id: "workflows.hub.detail.script" })}
        </h2>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "workflows.hub.detail.script.note" })}
        </p>
      </div>
      <div
        data-testid={TID_WORKFLOW_DETAIL_SCRIPT}
        className="overflow-hidden rounded-lg border border-border bg-card"
      >
        <div className="flex h-8 items-center justify-between border-b border-border px-3">
          <span className="font-mono text-ui-sm text-foreground-subtle">
            {`${name}.dwf.ts · TypeScript`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage({ id: "workflows.hub.detail.script.copy" })}
            onClick={copyScript}
          >
            <Copy className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
        <div className="max-h-[480px] overflow-auto">
          <CodeBlock code={script} language="typescript" />
        </div>
      </div>
    </section>
  );
}
