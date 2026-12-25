// Mid-task model switch confirmation (specs/conversation-actions.md).
import { memo, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const ModelSwitchWarningDialog = memo(function ModelSwitchWarningDialog({
  open,
  targetLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  targetLabel: string;
  /** dontShowAgain is the checkbox state at confirmation. */
  onConfirm: (dontShowAgain: boolean) => void;
  onCancel: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [dontShowAgain, setDontShowAgain] = useState(false);
  useEffect(() => {
    if (open) setDontShowAgain(false);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onCancel())}>
      <DialogContent className="max-w-md" data-testid="v4-model-switch-warning">
        <DialogHeader>
          <DialogTitle>
            {intl.formatMessage({ id: "chat.modelSwitchWarning.title" }, { model: targetLabel })}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "chat.modelSwitchWarning.description" })}
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
          <Checkbox
            checked={dontShowAgain}
            onCheckedChange={(checked) => setDontShowAgain(checked === true)}
            data-testid="v4-model-switch-warning-dismiss"
          />
          {intl.formatMessage({ id: "chat.modelSwitchWarning.dontShowAgain" })}
        </label>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button
            type="button"
            data-testid="v4-model-switch-warning-confirm"
            onClick={() => onConfirm(dontShowAgain)}
          >
            {intl.formatMessage({ id: "chat.modelSwitchWarning.confirm" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
