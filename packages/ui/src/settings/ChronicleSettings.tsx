// Chronicle, local screen memory (specs/chronicle-screen-memory.md): the settings group, the
// status hook and the title-bar indicator shown while it records.
import { useEffect, useState } from "react";
import { ScanText } from "lucide-react";
import type { ChronicleStatus } from "@orvlet/shared/chronicle";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import { Switch } from "@/components/ui/switch.js";
import { DesktopTopOverlayActionButton } from "@/DesktopTopOverlayActionButton.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export function useChronicleStatus(): ChronicleStatus | null {
  const chronicle = useOptionalPlatform()?.chronicle;
  const [snapshot, setSnapshot] = useState<{ owner: typeof chronicle; status: ChronicleStatus } | null>(null);
  useEffect(() => {
    setSnapshot(null);
    if (!chronicle) return;
    let cancelled = false;
    let receivedUpdate = false;
    const unsubscribe = chronicle.onStatusChanged((next) => {
      if (cancelled) return;
      receivedUpdate = true;
      setSnapshot({ owner: chronicle, status: next });
    });
    void chronicle.getStatus().then((next) => {
      if (!cancelled && !receivedUpdate) setSnapshot({ owner: chronicle, status: next });
    }, () => undefined);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [chronicle]);
  return snapshot && snapshot.owner === chronicle ? snapshot.status : null;
}

/** Title-bar indicator while Chronicle records, with Pause (turns the setting off). */
export function ChronicleIndicator() {
  const { intl } = useOrvletIntl();
  const status = useChronicleStatus();
  const { update } = useSettings();
  const [open, setOpen] = useState(false);
  if (status?.state !== "on") return null;
  const title = intl.formatMessage({ id: "chronicle.indicator" });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span className="relative inline-flex" data-testid="chronicle-indicator">
          <DesktopTopOverlayActionButton title={title} ariaLabel={title} testId="chronicle-indicator-button" onClick={() => setOpen(!open)}>
            <ScanText className="size-4" />
          </DesktopTopOverlayActionButton>
          <span aria-hidden="true" className="pointer-events-none absolute right-0.5 top-0.5 size-2 rounded-full bg-destructive ring-2 ring-background" />
        </span>
      </PopoverAnchor>
      <PopoverContent align="start" className="w-72 gap-2 p-3" aria-label={title}>
        <div className="text-ui-base font-medium">{title}</div>
        <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "chronicle.indicatorDescription" })}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setOpen(false);
            void update({ chronicleEnabled: false });
          }}
        >
          {intl.formatMessage({ id: "chronicle.pause" })}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

export function ChronicleSettingsGroup() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const chronicle = useOptionalPlatform()?.chronicle;
  const status = useChronicleStatus();
  const [excluded, setExcluded] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!chronicle || status?.state === "unavailable") return null;
  const save = (patch: Parameters<typeof update>[0]) =>
    void update(patch).catch((error: unknown) => {
      logger.warn("[chronicle] saving settings failed", { error: error instanceof Error ? error.message : String(error) });
      setNotice(intl.formatMessage({ id: "chronicle.saveFailed" }));
    });
  const excludedText = excluded ?? (settings?.chronicleExcludedApps ?? []).join(", ");
  const title = intl.formatMessage({ id: "chronicle.title" });
  const numberField = (key: "chronicleIntervalSeconds" | "chronicleRetentionDays", min: number, max: number, fallback: number) => (
    <Input
      type="number"
      min={min}
      max={max}
      aria-label={intl.formatMessage({ id: `chronicle.${key}` })}
      value={settings?.[key] ?? fallback}
      onChange={(event) => {
        const value = Math.round(Number(event.target.value));
        if (Number.isFinite(value) && value >= min && value <= max) save({ [key]: value });
      }}
    />
  );
  return (
    <section className="space-y-3" data-testid="settings-chronicle">
      <div className="text-ui-base font-medium text-foreground-subtle">{intl.formatMessage({ id: "chronicle.section" })}</div>
      <SettingsGroupCard>
        <SettingsRow
          label={title}
          description={intl.formatMessage({ id: "chronicle.description" })}
          control={
            <Switch
              aria-label={title}
              data-testid="settings-chronicle-enabled"
              checked={settings?.chronicleEnabled === true}
              disabled={!settings}
              onCheckedChange={(checked) => save({ chronicleEnabled: checked })}
            />
          }
          detail={
            <div className="text-ui-sm text-foreground-subtle" data-testid="settings-chronicle-status">
              {status?.state === "permission-missing"
                ? intl.formatMessage({ id: "chronicle.permissionMissing" })
                : status?.state === "on"
                  ? intl.formatMessage({ id: "chronicle.statusOn" }, { count: String(status.entriesToday) })
                  : intl.formatMessage({ id: "chronicle.statusOff" })}
              {notice ? <div className="text-destructive">{notice}</div> : null}
            </div>
          }
        />
        <SettingsRow label={intl.formatMessage({ id: "chronicle.chronicleIntervalSeconds" })} control={numberField("chronicleIntervalSeconds", 30, 600, 60)} />
        <SettingsRow label={intl.formatMessage({ id: "chronicle.chronicleRetentionDays" })} control={numberField("chronicleRetentionDays", 1, 30, 7)} />
        <SettingsRow
          label={intl.formatMessage({ id: "chronicle.excluded" })}
          description={intl.formatMessage({ id: "chronicle.excludedDescription" })}
          controlLayout="wide"
          control={
            <Input
              aria-label={intl.formatMessage({ id: "chronicle.excluded" })}
              value={excludedText}
              placeholder="Messages, com.apple.mail"
              onChange={(event) => setExcluded(event.target.value)}
              onBlur={() => {
                if (excluded === null) return;
                save({ chronicleExcludedApps: excluded.split(",").map((app) => app.trim()).filter(Boolean).slice(0, 100) });
                setExcluded(null);
              }}
            />
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "chronicle.recordBrowsers" })}
          description={intl.formatMessage({ id: "chronicle.recordBrowsersDescription" })}
          control={
            <Switch
              aria-label={intl.formatMessage({ id: "chronicle.recordBrowsers" })}
              data-testid="settings-chronicle-browsers"
              checked={settings?.chronicleRecordBrowsers === true}
              disabled={!settings}
              onCheckedChange={(checked) => save({ chronicleRecordBrowsers: checked })}
            />
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "chronicle.delete" })}
          description={intl.formatMessage({ id: "chronicle.deleteDescription" })}
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                void chronicle.deleteAll().then(
                  () => setNotice(intl.formatMessage({ id: "chronicle.deleted" })),
                  () => setNotice(intl.formatMessage({ id: "chronicle.saveFailed" })),
                )
              }
            >
              {intl.formatMessage({ id: "chronicle.deleteAction" })}
            </Button>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
