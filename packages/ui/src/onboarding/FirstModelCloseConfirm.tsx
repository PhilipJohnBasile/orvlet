// The three-choice question shown when the onboarding dialog is closed while the first model is
// downloading (specs/onboarding.md, "Closing during the first-model download").
import { Button } from "@/components/ui/button.js";
import { useFirstRunText } from "@/onboarding/firstRunText.js";

export function FirstModelCloseConfirm(props: {
  hasQueuedText: boolean;
  onKeepDownloading: () => void;
  onCancelDownload: () => void;
  onStay: () => void;
}) {
  const t = useFirstRunText();
  return (
    <div
      role="alertdialog"
      aria-labelledby="first-model-close-title"
      aria-describedby="first-model-close-description"
      data-testid="first-model-close-confirm"
      className="absolute inset-0 z-30 flex flex-col justify-center gap-4 bg-card px-8 py-8"
    >
      <h2 id="first-model-close-title" className="text-ui-xl font-semibold text-foreground">
        {t("firstRun.close.title")}
      </h2>
      <p id="first-model-close-description" className="text-ui-base text-foreground-subtle">
        {t("firstRun.close.body")}
        {props.hasQueuedText ? t("firstRun.close.queued") : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={props.onKeepDownloading} data-testid="first-model-close-keep">
          {t("firstRun.close.keep")}
        </Button>
        <Button type="button" variant="outline" onClick={props.onCancelDownload} data-testid="first-model-close-cancel">
          {t("firstRun.close.cancel")}
        </Button>
        <Button type="button" variant="ghost" onClick={props.onStay} data-testid="first-model-close-stay">
          {t("firstRun.close.stay")}
        </Button>
      </div>
    </div>
  );
}
