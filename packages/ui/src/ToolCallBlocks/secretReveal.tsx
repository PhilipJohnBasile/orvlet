// Display-only secret masking with a confirmed reveal (specs/secret-display-masking.md). A card or
// dialog keeps its own reveal state; nothing is remembered, and what runs or is stored is unchanged.
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export interface SecretReveal {
  revealed: boolean;
  /** Asks for confirmation, then reveals. */
  requestReveal: () => Promise<void>;
  hide: () => void;
}

export function useSecretReveal(): SecretReveal {
  const { intl } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const [revealed, setRevealed] = useState(false);
  const requestReveal = useCallback(async () => {
    const confirmed = await confirm({
      title: intl.formatMessage({ id: "secretDisplay.confirm.title" }),
      description: intl.formatMessage({ id: "secretDisplay.confirm.description" }),
      confirmLabel: intl.formatMessage({ id: "secretDisplay.confirm.show" }),
      testId: "secret-reveal-confirm",
    });
    if (confirmed) setRevealed(true);
  }, [confirm, intl]);
  const hide = useCallback(() => setRevealed(false), []);
  return { revealed, requestReveal, hide };
}

/** "N secrets hidden · Show" or "Secrets shown · Hide"; nothing when nothing was masked. */
export function SecretMaskNotice({ masked, reveal }: { masked: number; reveal: SecretReveal }) {
  const { intl } = useOrvletIntl();
  if (masked === 0) return null;
  return (
    <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="secret-mask-notice">
      {reveal.revealed ? (
        <EyeIcon aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <EyeOffIcon aria-hidden className="size-3.5 shrink-0" />
      )}
      <span>
        {reveal.revealed
          ? intl.formatMessage({ id: "secretDisplay.shown" })
          : intl.formatMessage(
              { id: masked === 1 ? "secretDisplay.hidden.one" : "secretDisplay.hidden.other" },
              { count: masked },
            )}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid={reveal.revealed ? "secret-hide" : "secret-reveal"}
        onClick={() => {
          if (reveal.revealed) reveal.hide();
          else void reveal.requestReveal();
        }}
      >
        {intl.formatMessage({ id: reveal.revealed ? "secretDisplay.hide" : "secretDisplay.show" })}
      </Button>
    </div>
  );
}
