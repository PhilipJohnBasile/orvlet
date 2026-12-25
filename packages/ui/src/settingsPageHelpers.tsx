import { SendNowModeSetting } from "@/settings/SendNowModeSetting.js";
import { TitleInstructionsRow } from "@/settings/TitleInstructionsRow.js";
import { SettingsScopeBar } from "@/settings/SettingsScopeBar.js";
import type { ReactNode } from "react";
import type { OrvletInteractionBehavior } from "@orvlet/shared";
import {
  TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH,
  TID_SETTINGS_NATIVE_SEARCH_SWITCH,
} from "@orvlet/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { ComposerSendShortcutRow } from "@/v4/composer/ComposerSendShortcutRow.js";
import { EmojiShortcodesSetting } from "@/settings/EmojiShortcodesSetting.js";
import { PlainTextComposerSetting } from "@/settings/PlainTextComposerSetting.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { InlineSavedTextRow } from "@/settings/InlineSavedTextRow.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { NotificationPreferencesGroup } from "@/settings/NotificationPreferencesGroup.js";
import { TranscriptNoticePreferencesGroup } from "@/settings/TranscriptNoticePreferencesGroup.js";
import { TimeAndFocusGroup } from "@/settings/TimeAndFocusGroup.js";
import { DesktopIntegrationRows } from "@/settings/DesktopIntegrationRows.js";
import { QuickEntrySettingsRow } from "@/settings/QuickEntrySettingsRow.js";
import { ImageAttachmentSizeRow } from "@/settings/ImageAttachmentSizeRow.js";
import { ModelRetriesRow } from "@/settings/ModelRetriesRow.js";
import { QuitConfirmationSettingsRow } from "@/settings/QuitConfirmationSettingsRow.js";
import { SessionRecapSettingsRow } from "@/settings/SessionRecapSettingsRow.js";
import { DockIconSettingsRow } from "@/settings/DockIconSettingsRow.js";
import { HardwareKeypadSettingsRows } from "@/settings/HardwareKeypadSettingsRows.js";
import { CompanionPetSettingsRows } from "@/settings/CompanionPetSettingsRows.js";
import { WakeSchedulerSettingsRow } from "@/settings/WakeSchedulerSettingsRow.js";
import { BleBuddySettingsRows } from "@/settings/BleBuddySettingsRows.js";
import { SendToOrvletServicesRow } from "@/settings/SendToOrvletServicesRow.js";
import { BackgroundActivitySettingsRow } from "@/settings/BackgroundActivitySettingsRow.js";
import { AutoSettleSettingsRow } from "@/settings/AutoSettleSettingsRow.js";
import { ResumeAtResetSettingsRow } from "@/settings/ResumeAtResetSettingsRow.js";
import { QuickQuoteSettingsRow } from "@/settings/QuickQuoteSettingsRow.js";
import { normalizeInterfaceMode, type InterfaceMode } from "@/lib/interfaceMode.js";
import {
  createSettingsPageConfig,
  resolveSettingsSectionForPlatform,
  type SettingsSectionId,
} from "@/settings/settingsPageConfig.js";
import { TranscriptViewDefaultRow } from "@/settings/TranscriptViewDefaultRow.js";
import { ShortcutsSpotlightSettings } from "@/settings/ShortcutsSpotlightSettings.js";
import { ReasoningDisplayRow } from "@/settings/ReasoningDisplayRow.js";

export { type SettingsSectionId };
export { createSettingsPageConfig, resolveSettingsSectionForPlatform };

function isMacUserAgent(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
}

function isLinuxUserAgent(): boolean {
  return typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
}

const TASK_AUTO_ARCHIVE_DAY_OPTIONS = [3, 7, 14, 30] as const;
const ORVLET_INTERACTION_BEHAVIOR_OPTIONS: readonly OrvletInteractionBehavior[] = ["queue", "guide"];

export interface GeneralSectionProps {
  interfaceMode?: InterfaceMode;
  setInterfaceMode?: (mode: InterfaceMode) => void;
  notificationEnabled: boolean;
  notificationSoundEnabled: boolean;
  keepAwakeWhileRunning?: boolean;
  desktopChromiumHardwareAccelerationEnabled?: boolean;
  isDesktop?: boolean;
  setNotificationEnabled: (enabled: boolean) => void;
  setNotificationSoundEnabled: (enabled: boolean) => void;
  taskAutoArchiveEnabled: boolean;
  taskAutoArchiveOlderThanDays: number;
  orvletInteractionBehavior: OrvletInteractionBehavior;
  askUserQuestionAutoResolutionEnabled?: boolean;
  onTaskAutoArchiveEnabledChange: (enabled: boolean) => Promise<void>;
  onTaskAutoArchiveOlderThanDaysChange: (days: number) => Promise<void>;
  onKeepAwakeWhileRunningChange?: (enabled: boolean) => Promise<void>;
  onDesktopChromiumHardwareAccelerationChange?: (enabled: boolean) => Promise<void>;
  onOrvletInteractionBehaviorChange: (behavior: OrvletInteractionBehavior) => Promise<void>;
  onAskUserQuestionAutoResolutionEnabledChange?: (enabled: boolean) => Promise<void>;
}

export function GeneralSectionContent({
  interfaceMode = "coding",
  setInterfaceMode = () => {},
  notificationEnabled,
  keepAwakeWhileRunning = false,
  desktopChromiumHardwareAccelerationEnabled = true,
  isDesktop,
  setNotificationEnabled,
  taskAutoArchiveEnabled,
  taskAutoArchiveOlderThanDays,
  orvletInteractionBehavior,
  askUserQuestionAutoResolutionEnabled = true,
  onTaskAutoArchiveEnabledChange,
  onTaskAutoArchiveOlderThanDaysChange,
  onKeepAwakeWhileRunningChange = async () => {},
  onDesktopChromiumHardwareAccelerationChange = async () => {},
  onOrvletInteractionBehaviorChange,
  onAskUserQuestionAutoResolutionEnabledChange = async () => {},
}: GeneralSectionProps) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });

  return (
    <div className="space-y-8">
      {isDesktop ? (
        <SettingsSubsection title={t("settings.general.appGroup")}>
          {/* Show in menu bar and Open at login (specs/native-desktop-edges.md). */}
          <DesktopIntegrationRows isMacDesktop={isMacUserAgent()} isLinuxDesktop={isLinuxUserAgent()} />
          {/* Dock icon choice (specs/dock-icon-customization.md). */}
          {isMacUserAgent() ? <DockIconSettingsRow /> : null}
          {/* Services ▸ Send Files / Send Text to Orvlet, opt-in (specs/dock-file-drop.md). */}
          {isMacUserAgent() ? <SendToOrvletServicesRow /> : null}
          {/* Quick Entry global shortcut (specs/desktop-windows.md). */}
          <QuickEntrySettingsRow />
          {/* Wake for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"). */}
          {isMacUserAgent() ? <WakeSchedulerSettingsRow /> : null}
          <SwitchRow
            label={t("settings.keepAwakeWhileRunning")}
            description={t("settings.keepAwakeWhileRunningDescription")}
            checked={keepAwakeWhileRunning}
            onChange={onKeepAwakeWhileRunningChange}
          />
          <SwitchRow
            label={t("settings.desktopChromiumHardwareAcceleration")}
            description={t("settings.desktopChromiumHardwareAccelerationDescription")}
            checked={desktopChromiumHardwareAccelerationEnabled}
            onChange={onDesktopChromiumHardwareAccelerationChange}
          />
          <QuitConfirmationSettingsRow />
        </SettingsSubsection>
      ) : null}

      {/* Quick-quote toolbar per surface (specs/quick-quote-toolbar.md, row 2675). */}
      <SettingsSubsection
        title={t("settings.general.quickQuoteGroup")}
        description="Selecting text copies it automatically and shows quick actions for the enabled surfaces."
      >
        <QuickQuoteSettingsRow />
      </SettingsSubsection>

      {/* Companion pet overlay (specs/companion-pet-overlay.md), hardware keypad keys
          (specs/hardware-keypad-adapter.md) and the Bluetooth LE buddy (specs/ble-hardware-buddy.md). */}
      {isDesktop && isMacUserAgent() ? (
        <SettingsSubsection title={t("settings.general.companionsGroup")}>
          <CompanionPetSettingsRows />
          <HardwareKeypadSettingsRows />
          <BleBuddySettingsRows />
        </SettingsSubsection>
      ) : null}

      {/* Shortcuts actions and the opt-in Spotlight index (specs/shortcuts-and-spotlight.md). */}
      {isDesktop ? <ShortcutsSpotlightSettings /> : null}

      {/* Per-event levels and sounds replace the former single sound switch (specs/tool-approvals.md). */}
      <NotificationPreferencesGroup
        enabled={notificationEnabled}
        onEnabledChange={setNotificationEnabled}
        disabled={!notificationEnabled}
        isMacDesktop={Boolean(isDesktop) && isMacUserAgent()}
      />

      {/* Four independent transcript notices (specs/council-cpu-cli-proof-and-owner-preflight.md, #3401). */}
      <TranscriptNoticePreferencesGroup />

      {/* Break reminders and quiet hours (specs/time-and-focus.md); Main owns the timers. */}
      {isDesktop ? <TimeAndFocusGroup /> : null}

      <SettingsScopeBar />
      <SettingsSubsection title={t("settings.general.tasksGroup")}>
        <AutoSettleSettingsRow />
        <ResumeAtResetSettingsRow />
        <BackgroundActivitySettingsRow />
        <ComposerSendShortcutRow />
        <PlainTextComposerSetting />
        <EmojiShortcodesSetting />
        <SendNowModeSetting />
        <SessionRecapSettingsRow />
        <ImageAttachmentSizeRow />
        <TitleInstructionsRow />
        <ModelRetriesRow />
        <SettingsRow
          label={t("settings.orvletInteractionBehavior")}
          description={t("settings.orvletInteractionBehaviorDescription")}
          control={
            <Select
              value={orvletInteractionBehavior}
              onValueChange={(value) => {
                void onOrvletInteractionBehaviorChange(value as OrvletInteractionBehavior);
              }}
            >
              <SelectTrigger
                size="lg"
                className="w-56 min-w-0 justify-between"
                aria-label={t("settings.orvletInteractionBehavior")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ORVLET_INTERACTION_BEHAVIOR_OPTIONS.map((behavior) => (
                  <SelectItem key={behavior} value={behavior}>
                    {t(`settings.orvletInteractionBehavior.option.${behavior}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SwitchRow
          label={t("settings.askUserQuestionAutoResolution")}
          description={t("settings.askUserQuestionAutoResolutionDescription")}
          checked={askUserQuestionAutoResolutionEnabled}
          testId={TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH}
          onChange={onAskUserQuestionAutoResolutionEnabledChange}
        />
        <SettingsRow
          label={t("settings.interfaceMode")}
          description={t("settings.interfaceMode.description")}
          control={
            <Select
              value={interfaceMode}
              onValueChange={(value) => setInterfaceMode(normalizeInterfaceMode(value))}
            >
              <SelectTrigger
                size="lg"
                className="w-56 min-w-0 justify-between"
                aria-label={t("settings.interfaceMode")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="coding">{t("settings.interfaceMode.coding")}</SelectItem>
                <SelectItem value="office">{t("settings.interfaceMode.office")}</SelectItem>
              </SelectContent>
            </Select>
          }
        />
        <SwitchRow
          label={t("settings.taskAutoArchive")}
          description={t("settings.taskAutoArchiveDescription")}
          checked={taskAutoArchiveEnabled}
          onChange={onTaskAutoArchiveEnabledChange}
        />
        <SettingsRow
          label={t("settings.taskAutoArchiveDays")}
          description={t("settings.taskAutoArchiveDaysDescription")}
          control={
            <Select
              value={String(taskAutoArchiveOlderThanDays)}
              onValueChange={(value) => {
                void onTaskAutoArchiveOlderThanDaysChange(Number(value));
              }}
              disabled={!taskAutoArchiveEnabled}
            >
              <SelectTrigger
                size="lg"
                className="w-full min-w-0 justify-between"
                aria-label={t("settings.taskAutoArchiveDays")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TASK_AUTO_ARCHIVE_DAY_OPTIONS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {t(`settings.taskAutoArchiveDays.option.${days}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </SettingsSubsection>
    </div>
  );
}

export interface ConversationSettingsProps {
  messageStreamShowTodos: boolean;
  toolGroupingExploreEnabled: boolean;
  toolGroupingTerminalEnabled: boolean;
  toolGroupingChangesEnabled: boolean;
  onMessageStreamShowTodosChange: (enabled: boolean) => Promise<void>;
  onToolGroupingExploreEnabledChange: (enabled: boolean) => Promise<void>;
  onToolGroupingTerminalEnabledChange: (enabled: boolean) => Promise<void>;
  onToolGroupingChangesEnabledChange: (enabled: boolean) => Promise<void>;
}

/** The Appearance page's Conversation group: how a task's message stream is displayed. */
export function ConversationSettingsGroup(props: ConversationSettingsProps) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  return (
    <SettingsSubsection
      title={t("settings.appearance.conversationTitle")}
      description={t("settings.appearance.conversationDescription")}
    >
      {/* specs/transcript-views.md "Reasoning display": replaces the former Show reasoning switch. */}
      <ReasoningDisplayRow />
      <SwitchRow
        label={t("settings.messageStreamShowTodos")}
        description={t("settings.messageStreamShowTodosDescription")}
        checked={props.messageStreamShowTodos}
        onChange={props.onMessageStreamShowTodosChange}
      />
      <SwitchRow
        label={t("settings.toolGroupingExplore")}
        description={t("settings.toolGroupingExploreDescription")}
        checked={props.toolGroupingExploreEnabled}
        onChange={props.onToolGroupingExploreEnabledChange}
      />
      <SwitchRow
        label={t("settings.toolGroupingTerminal")}
        description={t("settings.toolGroupingTerminalDescription")}
        checked={props.toolGroupingTerminalEnabled}
        onChange={props.onToolGroupingTerminalEnabledChange}
      />
      <SwitchRow
        label={t("settings.toolGroupingChanges")}
        description={t("settings.toolGroupingChangesDescription")}
        checked={props.toolGroupingChangesEnabled}
        onChange={props.onToolGroupingChangesEnabledChange}
      />
      <TranscriptViewDefaultRow />
    </SettingsSubsection>
  );
}

export interface TerminalSectionProps {
  terminalInheritSystemProfile?: boolean;
  terminalFontFamily?: string;
  terminalPredictiveEcho?: boolean;
  nativeSearchEnhancementsEnabled: boolean;
  onTerminalInheritSystemProfileChange?: (enabled: boolean) => Promise<void>;
  onTerminalFontFamilyChange?: (fontFamily: string) => Promise<void>;
  onTerminalPredictiveEchoChange?: (enabled: boolean) => Promise<void>;
  onNativeSearchEnhancementsEnabledChange: (enabled: boolean) => Promise<void>;
  /** Background terminals group, rendered with the local Host's services (specs/persistent-terminals.md). */
  backgroundTerminals?: ReactNode;
}

export function TerminalSectionContent({
  terminalInheritSystemProfile = true,
  terminalFontFamily = "",
  terminalPredictiveEcho = true,
  nativeSearchEnhancementsEnabled,
  onTerminalInheritSystemProfileChange = async () => {},
  onTerminalFontFamilyChange = async () => {},
  onTerminalPredictiveEchoChange = async () => {},
  onNativeSearchEnhancementsEnabledChange,
  backgroundTerminals,
}: TerminalSectionProps) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  return (
    <div className="space-y-8">
      <SettingsSubsection title={t("settings.terminal.shellGroup")}>
        <SwitchRow
          label={t("settings.terminalProfile")}
          description={t("settings.terminalProfileDescription")}
          checked={terminalInheritSystemProfile}
          onChange={onTerminalInheritSystemProfileChange}
        />
        <InlineSavedTextRow
          label={t("settings.terminalFontFamily")}
          description={t("settings.terminalFontFamilyDescription")}
          value={terminalFontFamily}
          placeholder={t("settings.terminalFontFamilyPlaceholder")}
          onSave={onTerminalFontFamilyChange}
        />
        <SwitchRow
          label={t("settings.terminalPredictiveEcho")}
          description={t("settings.terminalPredictiveEchoDescription")}
          checked={terminalPredictiveEcho}
          onChange={onTerminalPredictiveEchoChange}
        />
      </SettingsSubsection>

      {backgroundTerminals}

      <SettingsSubsection title={t("settings.terminal.searchGroup")}>
        <SwitchRow
          label={t("settings.nativeSearchEnhancements")}
          description={t("settings.nativeSearchEnhancementsDescription")}
          checked={nativeSearchEnhancementsEnabled}
          testId={TID_SETTINGS_NATIVE_SEARCH_SWITCH}
          onChange={onNativeSearchEnhancementsEnabledChange}
        />
      </SettingsSubsection>
    </div>
  );
}
