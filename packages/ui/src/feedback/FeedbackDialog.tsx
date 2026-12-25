/**
 * Feedback… (specs/issue-feedback.md): a prefilled, redacted GitHub issue the user reviews and
 * submits in their own browser, and a support bundle they may attach. Orvlet uploads nothing.
 */
import { useEffect, useMemo, useState } from "react";
import { DesktopCommandIds, type AppUsageSnapshot, type IPlatformService } from "@orvlet/shared";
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
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { buildIssuePreview, type FeedbackSystemInfo } from "./issueFeedback.js";
import { SupportBundleDialog, supportBundlePlatformOf } from "./SupportBundleDialog.js";

export function FeedbackDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft?: { title: string; body: string };
  platform: Pick<IPlatformService, "openExternal"> &
    Partial<
      Pick<
        IPlatformService,
        | "getWhatsNew"
        | "executeDesktopCommand"
        | "pickSupportBundleFiles"
        | "previewSupportBundle"
        | "saveSupportBundle"
        | "openSupportBundle"
        | "saveSupportBundleDraft"
      >
    >;
  /** Aggregate local usage for the support bundle's optional usage section. */
  loadUsageSnapshot?: () => Promise<AppUsageSnapshot>;
}) {
  const { open, draft, onOpenChange, platform, loadUsageSnapshot } = props;
  const bundlePlatform = useMemo(() => supportBundlePlatformOf(platform), [platform]);
  const [bundleOpen, setBundleOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [includeSystemDetails, setIncludeSystemDetails] = useState(true);
  const [system, setSystem] = useState<FeedbackSystemInfo>({});

  useEffect(() => {
    if (!open) return;
    setTitle(draft?.title ?? "");
    setBody(draft?.body ?? "");
  }, [draft, open]);

  useEffect(() => {
    if (!open || !platform.getWhatsNew) return;
    let cancelled = false;
    void platform
      .getWhatsNew()
      .then((info) => {
        if (cancelled) return;
        setSystem({
          ...(info.version ? { version: info.version } : {}),
          ...(info.commit ? { build: info.commit } : {}),
          ...(info.electronVersion ? { electron: info.electronVersion } : {}),
          ...(info.chromiumVersion ? { chromium: info.chromiumVersion } : {}),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, platform]);

  const preview = useMemo(() => {
    try {
      return buildIssuePreview({ title, body, includeSystemDetails, system });
    } catch (reason) {
      logger.warn("[feedback] building the issue failed", reason);
      return { title: "", body: "The text could not be prepared. Shorten it and try again.", redactions: 0, url: "", cut: false };
    }
  }, [body, includeSystemDetails, system, title]);

  const saveBundle = async () => {
    // Desktop: the selectable, previewed bundle (specs/support-bundle-row-1022.md).
    if (bundlePlatform) {
      setBundleOpen(true);
      return;
    }
    if (!platform.executeDesktopCommand) return;
    try {
      await platform.executeDesktopCommand(DesktopCommandIds.GenerateDiagnosticReport);
      toast("Support bundle saved. Attach this file to the issue if you want to share it.");
    } catch (reason) {
      logger.warn("[feedback] diagnostic report failed", reason);
      toast("The support bundle could not be saved", { variant: "warning" });
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="feedback-dialog" className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
          <DialogDescription>
            Opens a prefilled issue on GitHub in your browser, where you review and submit it. Orvlet sends nothing.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Input aria-label="Title" placeholder="Title" value={title} onChange={(event) => setTitle(event.target.value)} />
          <Textarea
            aria-label="What happened?"
            placeholder="What happened? What did you expect?"
            rows={6}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <label className="flex items-center gap-2 text-ui-sm">
            <Checkbox
              checked={includeSystemDetails}
              onCheckedChange={(value) => setIncludeSystemDetails(value === true)}
              data-testid="feedback-system-details"
            />
            Include system details (Orvlet version and build, Electron and Chromium versions)
          </label>
          <p className="text-ui-xs text-foreground-subtle">
            This text goes into the issue
            {preview.redactions > 0 ? `; ${preview.redactions} secret-like values, e-mail addresses or home folder paths were replaced` : ""}
            {preview.cut ? "; it was cut to fit the link" : ""}:
          </p>
          <pre
            className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-background p-2 font-mono text-ui-xs"
            data-testid="feedback-preview"
          >
            {preview.title ? `${preview.title}\n\n` : ""}
            {preview.body}
          </pre>
        </div>
        <DialogFooter>
          {bundlePlatform || platform.executeDesktopCommand ? (
            <Button variant="ghost" onClick={() => void saveBundle()} data-testid="feedback-save-bundle">
              Save support bundle…
            </Button>
          ) : null}
          <Button
            data-testid="feedback-open-issue"
            disabled={!title.trim() || !preview.url}
            onClick={() => {
              platform.openExternal(preview.url);
              onOpenChange(false);
            }}
          >
            Open issue in browser
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {bundlePlatform ? (
      <SupportBundleDialog
        open={bundleOpen}
        onOpenChange={setBundleOpen}
        platform={bundlePlatform}
        description={[preview.title, body.trim()].filter(Boolean).join("\n\n")}
        {...(loadUsageSnapshot ? { loadUsageSnapshot } : {})}
      />
    ) : null}
    </>
  );
}
