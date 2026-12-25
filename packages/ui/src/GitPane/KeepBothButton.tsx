// "Keep both" on one change in the Review pane (specs/review-and-diff.md, "Keep both"): keeps the proposed lines and puts the original lines back above them.
import { CopyPlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function KeepBothButton({ busy, onKeepBoth }: { busy: boolean; onKeepBoth: () => void }) {
  const { intl } = useOrvletIntl();
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={busy}
      title={intl.formatMessage({ id: "git.hunk.keepBothTitle" })}
      data-testid="git-hunk-keep-both"
      onClick={onKeepBoth}
    >
      <CopyPlusIcon />
      {intl.formatMessage({ id: "git.hunk.keepBoth" })}
    </Button>
  );
}
