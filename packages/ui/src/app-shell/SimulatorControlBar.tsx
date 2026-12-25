// Controls of the iOS Simulator pane (specs/ios-simulator-stream.md, "Device controls and capture", row 1802;
// specs/clean-pro-ui.md phase 4b, council round 1 item 12): labeled buttons for the frequent actions, a labeled More
// menu for the rest, the shared Select for the device (state never truncated) and display settings, and the Tools drawer. The same actions are command palette entries
// (lib/simulatorCommandBridge.ts).
import { useState, type ReactNode } from "react";
import {
  CameraIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  HomeIcon,
  LockIcon,
  RotateCcwIcon,
  RotateCwIcon,
  SmartphoneIcon,
  SquareIcon,
  Volume1Icon,
  Volume2Icon,
} from "lucide-react";
import {
  SIMULATOR_FRAME_RATES,
  SIMULATOR_RESOLUTIONS,
  normalizeSimulatorDisplaySettings,
  type SimulatorButton,
  type SimulatorDisplaySettings,
} from "@orvlet/shared/simulator-controls";
import { Button } from "@/components/ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { SimulatorControlsState } from "@/hooks/useSimulatorControls.js";
import { SimulatorToolsDrawer } from "@/app-shell/SimulatorToolsDrawer.js";

interface SimulatorControlBarProps {
  controls: SimulatorControlsState;
  deviceId: string;
  settings: SimulatorDisplaySettings;
  onSettings(settings: SimulatorDisplaySettings): void;
  onOpenDevice(udid: string): void;
  onOtherDevices?: () => void;
  onDetach?: () => void;
  agentDriving: boolean;
  statusBadge?: ReactNode;
  otherDevicesButton?: ReactNode;
}

const BUTTON_ICONS: Record<SimulatorButton, ReactNode> = {
  home: <HomeIcon aria-hidden="true" />,
  home_double: <HomeIcon aria-hidden="true" />,
  lock: <LockIcon aria-hidden="true" />,
  volume_up: <Volume2Icon aria-hidden="true" />,
  volume_down: <Volume1Icon aria-hidden="true" />,
};

export function SimulatorControlBar({
  controls,
  deviceId,
  settings,
  onSettings,
  onOpenDevice,
  onOtherDevices,
  onDetach,
  agentDriving,
  statusBadge,
  otherDevicesButton,
}: SimulatorControlBarProps) {
  const { intl } = useOrvletIntl();
  const [toolsOpen, setToolsOpen] = useState(false);
  const t = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id: `deviceScreen.sim.${id}` }, values);
  const entries = controls.menu ?? [];
  const known = entries.some((entry) => entry.udid === deviceId);
  const selected = entries.find((entry) => entry.udid === deviceId);
  const labeled = "h-7 shrink-0 gap-1 px-1 text-ui-sm";
  const ToolsChevron = toolsOpen ? ChevronDownIcon : ChevronRightIcon;
  const toggleTools = () => {
    const next = !toolsOpen;
    setToolsOpen(next);
    if (next) controls.readTools();
  };
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-3 py-2" data-testid="simulator-controls">
      {agentDriving || controls.recording ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {agentDriving ? (
            <span className="w-fit rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-ui-xs font-medium text-primary" role="status" data-testid="simulator-agent-badge">
              {t("agentDriving")}
            </span>
          ) : null}
          {controls.recording ? (
            <span className="w-fit rounded-md border border-destructive/25 bg-destructive/10 px-2 py-0.5 text-ui-xs font-medium text-destructive" role="status" data-testid="simulator-recording-badge">
              {t("recording")}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="flex items-center gap-1.5">
        <Select value={deviceId} onValueChange={onOpenDevice} onOpenChange={(open) => { if (open) controls.refreshMenu(); }}>
          <SelectTrigger aria-label={t("menu")} data-testid="simulator-menu" className="h-8 min-w-0 flex-1 text-ui-sm">
            {/* The name may truncate; the state never does (council round 1, item 12). */}
            <SelectValue>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="min-w-0 truncate" data-testid="simulator-menu-name">{selected ? `${selected.name} · ${selected.osVersion}` : deviceId}</span>
                {selected ? (
                  <span className="inline-flex shrink-0 items-center gap-1">
                    <span
                      aria-hidden="true"
                      className={selected.state === "booted" ? "size-1.5 shrink-0 rounded-full bg-success" : "size-1.5 shrink-0 rounded-full bg-foreground-subtlest"}
                    />
                    <span
                      className="shrink-0 text-ui-sm text-foreground-subtle"
                      data-testid="simulator-menu-state"
                    >
                      {t(`state.${selected.state}`)}
                    </span>
                  </span>
                ) : null}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {known ? null : <SelectItem value={deviceId}>{deviceId}</SelectItem>}
            {entries.map((entry) => (
              <SelectItem key={entry.udid} value={entry.udid} disabled={entry.state !== "booted"}>
                {t("menuOption", { name: entry.name, os: entry.osVersion, state: t(`state.${entry.state}`) })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {statusBadge}
        {!onOtherDevices ? otherDevicesButton : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ToolbarIconButton label={t("more")} className="shrink-0" data-testid="simulator-more" icon={<EllipsisIcon aria-hidden="true" />} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {(["volume_up", "volume_down"] as const).map((button) => (
              <DropdownMenuItem key={button} data-testid={`simulator-button-${button}`} onSelect={() => controls.press(button)}>
                {BUTTON_ICONS[button]}
                <span>{t(`button.${button}`)}</span>
              </DropdownMenuItem>
            ))}
            {(["left", "right"] as const).map((direction) => (
              <DropdownMenuItem key={direction} data-testid={`simulator-rotate-${direction}`} onSelect={() => controls.rotate(direction)}>
                {direction === "left" ? <RotateCcwIcon aria-hidden="true" /> : <RotateCwIcon aria-hidden="true" />}
                <span>{t(`rotate.${direction}`)}</span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="simulator-folder" onSelect={controls.chooseFolder}>
              <FolderOpenIcon aria-hidden="true" />
              <span>{t("folder.choose")}</span>
            </DropdownMenuItem>
            {onOtherDevices ? (
              <DropdownMenuItem data-testid="simulator-other-devices" onSelect={onOtherDevices}>
                <SmartphoneIcon aria-hidden="true" />
                <span>{intl.formatMessage({ id: "deviceScreen.otherDevices" })}</span>
              </DropdownMenuItem>
            ) : null}
            {onDetach ? (
              <DropdownMenuItem data-testid="simulator-detach" onSelect={onDetach}>
                <ExternalLinkIcon aria-hidden="true" />
                <span>{t("detach")}</span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1" role="toolbar" aria-label={t("toolbar")}>
        <div className="inline-grid grid-cols-4 items-center gap-0.5" data-testid="simulator-buttons">
          {(["home", "lock"] as const).map((button) => (
            <Button key={button} type="button" variant="ghost" size="sm" className={labeled} data-testid={`simulator-button-${button}`} onClick={() => controls.press(button)}>
              {BUTTON_ICONS[button]}
              {t(`button.${button}`)}
            </Button>
          ))}
          <Button type="button" variant="ghost" size="sm" className={labeled} title="⌘S" data-testid="simulator-screenshot" onClick={controls.screenshot}>
            <CameraIcon aria-hidden="true" />
            {t("screenshot")}
          </Button>
          <Button type="button" variant="ghost" size="sm" className={labeled} title="⌘R" data-testid="simulator-record" aria-pressed={controls.recording} onClick={controls.toggleRecording}>
            {controls.recording ? <SquareIcon aria-hidden="true" className="fill-destructive text-destructive" /> : <CircleDotIcon aria-hidden="true" />}
            {t(controls.recording ? "record.stop" : "record.start")}
          </Button>
        </div>
        <div className="flex items-center gap-1" data-testid="simulator-display-settings">
          <Select value={String(settings.frameRate)} onValueChange={(value) => onSettings(normalizeSimulatorDisplaySettings({ ...settings, frameRate: Number(value) }))}>
            <SelectTrigger variant="input" size="sm" aria-label={t("frameRate")} data-testid="simulator-frame-rate" className="h-7 w-fit gap-1 px-2 text-ui-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SIMULATOR_FRAME_RATES.map((rate) => <SelectItem key={rate} value={String(rate)}>{t("frameRateOption", { rate })}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={String(settings.resolution)} onValueChange={(value) => onSettings(normalizeSimulatorDisplaySettings({ ...settings, resolution: Number(value) }))}>
            <SelectTrigger variant="input" size="sm" aria-label={t("resolution")} data-testid="simulator-resolution" className="h-7 w-fit gap-1 px-2 text-ui-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SIMULATOR_RESOLUTIONS.map((edge) => <SelectItem key={edge} value={String(edge)}>{t("resolutionOption", { edge })}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Button
          type="button"
          variant="ghost-muted"
          size="sm"
          className={labeled}
          aria-expanded={toolsOpen}
          data-testid="simulator-tools-toggle"
          onClick={toggleTools}
        >
          <ToolsChevron className="size-3.5" aria-hidden="true" />
          {t("tools")}
        </Button>
      </div>
      <SimulatorToolsDrawer controls={controls} open={toolsOpen} onToggle={toggleTools} hideTrigger />
      <p
        className={controls.savedPath || controls.folder ? "break-all text-ui-sm text-foreground-subtlest" : "sr-only"}
        data-testid="simulator-save-location"
      >
        {controls.folder ? t("folder.chosen", { path: controls.folder }) : t("folder.workspace")}
      </p>
      {controls.savedPath ? <p className="break-all text-ui-sm text-foreground-subtle" data-testid="simulator-saved">{t("saved", { path: controls.savedPath })}</p> : null}
      {controls.error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="simulator-error">{t("error", { message: controls.error })}</p> : null}
    </div>
  );
}
