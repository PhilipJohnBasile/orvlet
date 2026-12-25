// Tools drawer of the iOS Simulator pane (row 3166, specs/ios-simulator-stream.md, "Tools drawer"; specs/clean-pro-ui.md
// phase 4b): light/dark, text size and per-app permissions of the open device as inspector rows. Every value shown is
// the one the device reported back after the change, and it is the control's own state: the selected segment, the
// selected item or the field text. A control the device does not report is hidden. Location is read from a probe app
// that asks CoreLocation on the device (packages/desktop/src/main/mobileDevices/simulatorLocationProbe.ts).
import { useEffect, useState, type ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon, CrosshairIcon } from "lucide-react";
import {
  SIMULATOR_APPEARANCES,
  SIMULATOR_PERMISSION_ACTIONS,
  SIMULATOR_PERMISSION_SERVICES,
  SIMULATOR_TEXT_SIZES,
  type SimulatorPermissionAction,
  type SimulatorPermissionService,
} from "@orvlet/shared/simulator-tools";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { SimulatorControlsState } from "@/hooks/useSimulatorControls.js";

const NO_APP = "__none__";
/** The action whose result the device reports back as each permission state; the selected segment follows the state. */
const ACTION_OF_STATE = { allowed: "grant", denied: "revoke", ask: "reset" } as const satisfies Record<"allowed" | "denied" | "ask", SimulatorPermissionAction>;

function Row({ label, testId, reported, children }: { label: string; testId: string; reported?: string | undefined; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-start gap-2" data-testid={testId} data-reported={reported}>
      <span className="pt-1 text-ui-sm text-foreground-subtle">{label}</span>
      <div className="flex min-w-0 items-center gap-1">{children}</div>
    </div>
  );
}

export function SimulatorToolsDrawer({
  controls,
  open: controlledOpen,
  onToggle,
  hideTrigger = false,
}: {
  controls: SimulatorControlsState;
  open?: boolean;
  onToggle?: () => void;
  hideTrigger?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id: `deviceScreen.sim.tools${id ? `.${id}` : ""}` }, values);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [service, setService] = useState<SimulatorPermissionService>("photos");
  const tools = controls.tools;
  // The point the device reported is the state of the fields.
  const reported = controls.location;
  useEffect(() => {
    if (!reported) return;
    setLat(reported.latitude.toFixed(4));
    setLon(reported.longitude.toFixed(4));
  }, [reported]);
  const toggle = () => {
    if (onToggle) {
      onToggle();
      return;
    }
    const next = !open;
    setUncontrolledOpen(next);
    if (next) controls.readTools();
  };
  const permissionState = tools?.permissions[service] ?? "ask";
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  if (hideTrigger && !open) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="simulator-tools">
      {!hideTrigger ? (
        <Button type="button" variant="ghost-muted" size="sm" className="w-fit gap-1 px-1.5 text-ui-sm" aria-expanded={open} data-testid="simulator-tools-toggle" onClick={toggle}>
          <Chevron className="size-3.5" aria-hidden="true" />
          {t("")}
        </Button>
      ) : null}
      {open ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2" data-testid="simulator-tools-drawer">
          {tools === null ? (
            <p className="text-ui-sm text-foreground-subtle" role="status">…</p>
          ) : tools.appearance === null && tools.textSize === null ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="simulator-tools-unavailable">{t("unavailable")}</p>
          ) : null}
          {tools?.appearance ? (
            <Row label={t("appearance")} testId="simulator-tools-appearance">
              <SegmentedControl
                label={t("appearance")}
                value={tools.appearance}
                onValueChange={controls.setAppearance}
                options={SIMULATOR_APPEARANCES.map((value) => ({ value, label: t(`appearance.${value}`), testId: `simulator-tools-appearance-${value}` }))}
              />
            </Row>
          ) : null}
          {tools?.textSize ? (
            <Row label={t("textSize")} testId="simulator-tools-text-size">
              <Select value={tools.textSize} onValueChange={(value) => controls.setTextSize(value as (typeof SIMULATOR_TEXT_SIZES)[number])}>
                <SelectTrigger aria-label={t("textSize")} data-testid="simulator-tools-text-size-select" className="h-7 min-w-0 max-w-52 text-ui-sm capitalize">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SIMULATOR_TEXT_SIZES.map((size) => <SelectItem key={size} value={size} className="capitalize">{size}</SelectItem>)}
                </SelectContent>
              </Select>
            </Row>
          ) : null}
          {tools && tools.apps.length > 0 ? (
            <div className="flex flex-col gap-2" data-testid="simulator-tools-permissions">
              <Row label={t("app")} testId="simulator-tools-app-row">
                <Select value={tools.bundleId ?? NO_APP} onValueChange={(value) => controls.readTools(value === NO_APP ? undefined : value)}>
                  <SelectTrigger aria-label={t("app")} data-testid="simulator-tools-app" className="h-7 min-w-0 max-w-52 text-ui-sm">
                    <SelectValue placeholder={t("app.none")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_APP}>{t("app.none")}</SelectItem>
                    {tools.apps.map((app) => <SelectItem key={app.bundleId} value={app.bundleId}>{app.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Row>
              {tools.bundleId ? (
                <Row label={t("permission")} testId="simulator-tools-permission-row">
                  <Select value={service} onValueChange={(value) => setService(value as SimulatorPermissionService)}>
                    <SelectTrigger aria-label={t("permission")} data-testid="simulator-tools-service" className="h-7 min-w-0 text-ui-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Object.keys(SIMULATOR_PERMISSION_SERVICES).map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <SegmentedControl
                    label={t("permission")}
                    testId="simulator-tools-permission-state"
                    value={ACTION_OF_STATE[permissionState]}
                    onValueChange={(action) => controls.setPermission(tools.bundleId!, service, action)}
                    options={SIMULATOR_PERMISSION_ACTIONS.map((action) => ({ value: action, label: t(action), testId: `simulator-tools-permission-${action}` }))}
                  />
                </Row>
              ) : null}
            </div>
          ) : null}
          <Row label={t("location")} testId="simulator-tools-location" reported={reported ? `${reported.latitude.toFixed(4)}, ${reported.longitude.toFixed(4)}` : undefined}>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="grid grid-cols-2 gap-1">
                <Input size="sm" aria-label={t("location.latitude")} className="h-7 min-w-0 text-ui-sm" data-testid="simulator-tools-location-lat" inputMode="decimal" placeholder="Lat" value={lat} onChange={(event) => setLat(event.target.value)} />
                <Input size="sm" aria-label={t("location.longitude")} className="h-7 min-w-0 text-ui-sm" data-testid="simulator-tools-location-lon" inputMode="decimal" placeholder="Lon" value={lon} onChange={(event) => setLon(event.target.value)} />
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <Button type="button" size="sm" variant="outline" className="text-ui-sm" data-testid="simulator-tools-location-set" disabled={!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon)) || lat.trim() === "" || lon.trim() === ""} onClick={() => controls.setLocation(Number(lat), Number(lon))}>
                  {t("location.set")}
                </Button>
                <Button type="button" size="sm" variant="ghost-muted" className="gap-1.5 px-2 text-ui-sm" data-testid="simulator-tools-location-read" onClick={() => controls.readLocation()}>
                  <CrosshairIcon aria-hidden="true" />
                  {t("location.read")}
                </Button>
              </div>
            </div>
          </Row>
        </div>
      ) : null}
    </div>
  );
}
