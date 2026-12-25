/* eslint-disable max-lines -- The model menu must simultaneously manage the trigger, model items, provider group submenus, and focus recovery; splitting it up would increase the synchronization cost of the controlled Dropdown state. */
import { MODEL_SELECT_PLACEMENT_LABELS, orderModelGroupsByPlacement, type ModelSelectPlacement } from "@/lib/modelSelectPlacement.js";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import {
  AlertCircle,
  CheckIcon,
  ChevronDownIcon,
  CornerDownRight,
  Cpu,
  Download,
  LoaderIcon,
  Scale,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import {
  TID_CHAT_MODEL_SELECT_GROUP,
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_CHAT_MODEL_SELECT_TRIGGER,
  testId,
} from "@orvlet/shared";
import {
  isCoarseTouchDevice,
  shouldRestoreChatInputFocusAfterPickerClose,
} from "@/lib/pickerFocus.js";
import { ModelMark, ProviderMark } from "@/components/ui/ModelMark.js";
import type { ProviderConfigObject } from "@orvlet/provider";
import { RollingToolbarLabel } from "@/chat-input-toolbar/RollingToolbarLabel.js";
import { ModelInputCapabilityBadge } from "@/components/ModelInputCapabilityBadge.js";
import { shouldShowModelProviderLevel } from "@/lib/modelSelectProviderLevel.js";
import {
  parseTypedModelSelections,
  searchModelGroups,
} from "@/lib/modelPickerModel.js";
import type { ModelPickerRef } from "@orvlet/shared/model-picker-visibility";

export interface ModelSelectGroupItem {
  key: string;
  value: string;
  name: string;
  /** Hover text when it differs from `name`, such as the full id of a file-path model. */
  title?: string;
  /** Provider name used for the row's family mark when the model name is generic. */
  providerLabel?: string;
  /** Provider's configured brand logo used as fallback when the model family has no specific mark. */
  providerLogo?: ProviderConfigObject["logo"];
  badgeLabel?: string;
  /** Live resident indicator when this local model is currently loaded in memory (e.g. "Loaded"). */
  residentLabel?: string;
  /** Tooltip explaining the resident status (e.g. adapter / memory footprint). */
  residentTitle?: string;
  supportsVisionInput?: boolean;
  /** Why this AI cannot be used now; the row stays listed with the reason (row 3226). */
  unavailableReason?: string;
  /** What this AI can do, from its capability description (row 3226). */
  optionsLabel?: string;
}

export interface ModelSelectConnectionOption {
  key: string;
  label: string;
  badgeLabel?: string;
  value: string;
  providerId: string;
  familyId: string;
  mode: "oauth" | "apiKey";
  disabled?: boolean;
}

export { orderModelGroupsByPlacement };
export type { ModelSelectPlacement };

export interface ModelSelectGroup {
  key: string;
  label: string;
  labelBadge?: string;
  /** Live resident indicator when a model in this group is currently loaded in memory. */
  residentLabel?: string;
  residentTitle?: string;
  /** The provider's configured brand mark, when it has one. */
  logo?: ProviderConfigObject["logo"];
  directItems?: boolean;
  /** Where the AIs of this group run: this Mac, a provider's cloud, or an installed agent (row 3226 sections). */
  placement?: ModelSelectPlacement;
  selectedOptionKey?: string;
  connectionOptions?: ModelSelectConnectionOption[];
  items: ModelSelectGroupItem[];
}

export interface ModelSelectFooterAction {
  key: string;
  label: string;
  selected?: boolean;
  /** Keeps the menu open after the click (a toggle). */
  keepOpen?: boolean;
  onSelect?: () => void;
}

const EMPTY_MODEL_SELECT_FOOTER_ACTIONS: readonly ModelSelectFooterAction[] = [];
export const MODEL_CONFIG_SELECT_BADGE_CLASS_NAME =
  "shrink-0 rounded-md bg-tag px-1.5 py-px text-ui-xs font-medium leading-normal text-foreground-subtle";
export const MODEL_CONFIG_SELECT_RESIDENT_BADGE_CLASS_NAME =
  "inline-flex shrink-0 items-center gap-1 rounded-md bg-success/10 px-1.5 py-px text-ui-xs font-medium leading-normal text-success";

function isFamilyConnectionGroup(
  group: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge">,
): boolean {
  return (
    group.key.startsWith("family:") ||
    Boolean(group.labelBadge?.trim()) ||
    (group.connectionOptions?.length ?? 0) > 0
  );
}

function shouldRenderModelGroupSeparator(
  previousGroup: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge" | "placement"> | undefined,
  currentGroup: Pick<ModelSelectGroup, "connectionOptions" | "key" | "labelBadge" | "placement">,
): boolean {
  if (!previousGroup) {
    return false;
  }
  if (previousGroup.placement !== currentGroup.placement) {
    return true;
  }
  return isFamilyConnectionGroup(previousGroup) || isFamilyConnectionGroup(currentGroup);
}

function isModelSelectGroupSelected(
  group: Pick<ModelSelectGroup, "items">,
  normalizedValue: string,
): boolean {
  return group.items.some((item) => item.value === normalizedValue);
}

function getModelTriggerLabelClassName({
  labelVisibilityClassName,
  triggerLabelClassName,
}: {
  labelVisibilityClassName: string | undefined;
  triggerLabelClassName?: string;
}): string {
  if (triggerLabelClassName?.trim()) {
    return triggerLabelClassName;
  }

  return cn("min-w-0 text-left", labelVisibilityClassName);
}

interface ModelConfigSelectProps {
  modelGroups: readonly ModelSelectGroup[];
  normalizedValue: string;
  triggerLabel: string;
  triggerLabelPrefix?: string;
  triggerLabelValue?: string;
  triggerLabelPrefixClassName?: string;
  triggerLabelValueClassName?: string;
  showManageModelsAction: boolean;
  lockReasonMessage: string;
  isItemLocked: (candidateValue: string) => boolean;
  onValueChange: (value: string) => void;
  onConnectionValueChange?: (option: ModelSelectConnectionOption) => void;
  disabled?: boolean;
  tooltipTitle?: string;
  guideTooltipTitle?: ReactNode;
  guideTooltipOpen?: boolean;
  onGuideTooltipDismiss?: () => void;
  shortcutLabel?: string;
  triggerRef?: RefObject<HTMLSpanElement | null>;
  /** When open, the menu is controlled by the caller; when uncontrolled, it keeps the component's original internal open state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  openRequestKey?: number;
  pendingLabel?: string | null;
  pending?: boolean;
  labelVisibilityClassName?: string;
  indicatorClassName?: string;
  triggerClassName?: string;
  triggerIconClassName?: string;
  triggerLabelClassName?: string;
  triggerTestId?: string;
  formatTriggerLabel?: (label: string) => string;
  /** When false, the flat model list of the first provider-less group is displayed. */
  showProviderLevel?: boolean;
  /** Overrides the provider submenu's model menu style; does not stretch to fit the content and keeps a minimum width. */
  providerSubmenuClassName?: string;
  footerActions?: readonly ModelSelectFooterAction[];
  /**
   * Row P2-2: configured providers that cannot serve a request yet sit under one collapsed submenu after the ready ones.
   * Absent or empty: no such submenu.
   */
  notReadyGroups?: {
    /** Submenu title; the count is appended. */
    label: string;
    providers: ReadonlyArray<{ key: string; label: string; reason: "needs-key" | "incomplete" }>;
    /** What each reason says next to the provider. */
    reasons: Record<"needs-key" | "incomplete", string>;
    /** Picking a row: Settings on Model providers. */
    onPick: () => void;
  };
  manageModelsLabel?: string;
  onManageModels?: () => void;
  focusSelectorOnClose?: string | null;
  contentSide?: "top" | "bottom" | "left" | "right";
  contentAlign?: "start" | "center" | "end";
  /**
   * Standalone options placed above all grouped provider sections (separated by a divider),
   * such as placing "Session Model" at the top of the workflow configuration select.
   */
  leadingItems?: readonly ModelSelectGroupItem[];
  /** Optional heading shown above leadingItems (for example "Recent"). */
  leadingItemsLabel?: string;
  /** Small badge rendered after the trigger label (e.g. "Session Model" or "Unavailable"). */
  triggerBadge?: ReactNode;
  /**
   * A search field above the list (specs/model-picker-visibility.md): typing filters the models with a
   * match count per provider; a model word followed by a level word ("opus high") offers that model at
   * that level, which `onValueChange` receives as a `typed:` value.
   */
  enableSearch?: boolean;
  /** Text the search field starts with when the picker opens (`/model <text>`, row 2233). */
  initialSearchQuery?: string;
  /** The reasoning levels a model declares; needed for "model plus level" typing. */
  levelsFor?: (ref: ModelPickerRef) => readonly string[];
  /** Row 3141: models selected with Shift-click for one task each; only used by a new-task draft. */
  multiSelectValues?: readonly string[];
  onMultiSelectToggle?: (value: string) => void;
  multiSelectHint?: string;
}

export const ModelConfigSelect = memo(function ModelConfigSelectComponent({
  modelGroups,
  normalizedValue,
  triggerLabel,
  triggerLabelPrefix,
  triggerLabelValue,
  triggerLabelPrefixClassName,
  triggerLabelValueClassName,
  showManageModelsAction,
  lockReasonMessage,
  isItemLocked,
  onValueChange,
  onConnectionValueChange,
  disabled,
  tooltipTitle,
  guideTooltipTitle,
  guideTooltipOpen = false,
  onGuideTooltipDismiss,
  shortcutLabel,
  triggerRef,
  open: controlledOpen,
  onOpenChange,
  openRequestKey = 0,
  pendingLabel,
  pending,
  labelVisibilityClassName = "hidden @xl/composer:inline-flex",
  indicatorClassName,
  triggerClassName,
  triggerIconClassName = "inline-flex",
  triggerLabelClassName: customTriggerLabelClassName,
  triggerTestId = TID_CHAT_MODEL_SELECT_TRIGGER,
  formatTriggerLabel,
  showProviderLevel,
  providerSubmenuClassName,
  footerActions = EMPTY_MODEL_SELECT_FOOTER_ACTIONS,
  notReadyGroups,
  manageModelsLabel,
  onManageModels,
  focusSelectorOnClose = '[data-testid="chat-input"]',
  contentSide = "top",
  contentAlign = "start",
  leadingItems,
  leadingItemsLabel,
  triggerBadge,
  enableSearch = false,
  initialSearchQuery,
  levelsFor,
  multiSelectValues,
  onMultiSelectToggle,
  multiSelectHint,
}: ModelConfigSelectProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Shift is read at pointer/key time; Radix's onSelect has no modifier information (row 3141).
  const selectGestureShiftRef = useRef(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const lastOpenRequestKeyRef = useRef(openRequestKey);
  const hasSelectableModel = modelGroups.length > 0;
  // Several providers nest their models in submenus; a single plain provider lists its models directly.
  const shouldShowProviderLevel = showProviderLevel ?? shouldShowModelProviderLevel(modelGroups);
  // Model names and provider values may be case-sensitive; forcing uppercase would turn `<synthetic>` into `<SYNTHETIC>`, which are not the original values.
  const triggerDisplayLabel = triggerLabel;
  const renderedTriggerDisplayLabel =
    formatTriggerLabel?.(triggerDisplayLabel) ?? triggerDisplayLabel;
  const renderedPendingLabel =
    pendingLabel && formatTriggerLabel ? formatTriggerLabel(pendingLabel) : pendingLabel;
  const currentTriggerLabel =
    pending && renderedPendingLabel ? renderedPendingLabel : renderedTriggerDisplayLabel;
  const currentTriggerTitle = pending && pendingLabel ? pendingLabel : triggerDisplayLabel;
  const triggerLabelClassName = getModelTriggerLabelClassName({
    labelVisibilityClassName,
    triggerLabelClassName: customTriggerLabelClassName,
  });

  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) setSearchQuery("");
      if (controlledOpen === undefined) {
        setUncontrolledOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [controlledOpen, onOpenChange],
  );

  useEffect(() => {
    if (openRequestKey <= 0 || openRequestKey === lastOpenRequestKeyRef.current) {
      return;
    }
    lastOpenRequestKeyRef.current = openRequestKey;

    if (disabled) {
      return;
    }

    // The model menu is a controlled DropdownMenu; keyboard shortcuts cannot rely on simulated clicks to trigger it.
    // When Tooltip/Dropdown layers are merged via asChild refs, clicks may fail to find the real trigger; the open state is controlled directly here.
    handlePopoverOpenChange(true);
    triggerRef?.current?.focus();
  }, [disabled, handlePopoverOpenChange, openRequestKey, triggerRef]);

  const searching = enableSearch && searchQuery.trim().length > 0;
  const searchedGroups = useMemo(
    () => (searching ? searchModelGroups(modelGroups, searchQuery) : []),
    [modelGroups, searchQuery, searching],
  );
  const typedSelections = useMemo(
    () => (searching && levelsFor ? parseTypedModelSelections(modelGroups, searchQuery, levelsFor) : []),
    [levelsFor, modelGroups, searchQuery, searching],
  );
  const searchPlaceholder = "Search models, e.g. opus high";
  const searchEmptyLabel = "No model matches";

  // Seed the search when the picker opens (close clears it in handlePopoverOpenChange).
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current && initialSearchQuery !== undefined) {
      setSearchQuery(initialSearchQuery);
    }
    wasOpenRef.current = open;
  }, [open, initialSearchQuery]);

  // The menu focuses its first item when it opens; with a search field the field takes the focus next.
  useEffect(() => {
    if (!open || !enableSearch) return undefined;
    const timer = setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [enableSearch, open]);

  const handleModelValueChange = useCallback(
    (nextValue: string) => {
      onValueChange(nextValue);
    },
    [onValueChange],
  );

  const triggerAriaLabel = useMemo(() => {
    return pending && pendingLabel ? pendingLabel : (tooltipTitle ?? currentTriggerTitle);
  }, [currentTriggerTitle, pending, pendingLabel, tooltipTitle]);

  const renderModelItem = useCallback(
    (item: ModelSelectGroupItem) => {
      const itemLocked = isItemLocked(item.value);
      const itemSelected = item.value === normalizedValue;
      const itemMultiSelected = multiSelectValues?.includes(item.value) ?? false;
      // React's key cannot be spread along with props; otherwise the dev environment will raise a warning in the CDP console.
      const itemKey = item.key;
      const commonProps = {
        "data-model-option-locked": itemLocked ? "true" : undefined,
        "data-model-option-selected": itemSelected ? "true" : undefined,
        "data-model-option-multi-selected": itemMultiSelected ? "true" : undefined,
        "data-testid": testId(TID_CHAT_MODEL_SELECT_ITEM, item.value),
        "data-checked": itemSelected ? "true" : undefined,
      } as const;
      const subtitleText = item.unavailableReason ?? item.optionsLabel;
      const content = (
        <>
          <span className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
            <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm bg-surface">
              <ModelMark
                label={item.name}
                providerLabel={item.providerLabel}
                logo={item.providerLogo}
                className="size-4"
              />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate font-mono font-medium text-foreground" title={item.title ?? item.name}>
                  {item.name}
                </span>
                {item.residentLabel ? (
                  <span
                    className={MODEL_CONFIG_SELECT_RESIDENT_BADGE_CLASS_NAME}
                    data-testid="model-option-resident"
                    title={item.residentTitle ?? "Loaded in memory"}
                  >
                    <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                    {item.residentLabel}
                  </span>
                ) : null}
                {item.badgeLabel ? (
                  <span className={MODEL_CONFIG_SELECT_BADGE_CLASS_NAME}>{item.badgeLabel}</span>
                ) : null}
                {item.supportsVisionInput ? <ModelInputCapabilityBadge /> : null}
              </span>
              {subtitleText ? (
                <span
                  data-testid={item.unavailableReason ? "model-option-unavailable-reason" : "model-option-capabilities"}
                  className={cn(
                    "min-w-0 line-clamp-2 text-ui-sm leading-snug",
                    item.unavailableReason ? "text-foreground-subtlest" : "text-foreground-subtle",
                  )}
                  title={subtitleText}
                >
                  {subtitleText}
                </span>
              ) : null}
            </span>
          </span>
          {itemMultiSelected ? (
            <CheckIcon className="size-4 shrink-0 text-primary" data-model-multi-check="true" />
          ) : null}
          {itemLocked ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className="inline-flex size-4 items-center justify-center rounded-full text-foreground-subtlest hover:text-foreground-subtle"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                  >
                    <AlertCircle className="size-4" />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="right" align="center" sideOffset={6}>
                  {lockReasonMessage}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : null}
          {itemLocked && itemSelected ? (
            <CheckIcon className="size-4 text-primary" />
          ) : null}
        </>
      );

      if (itemLocked) {
        return (
          <DropdownMenuItem
            key={itemKey}
            {...commonProps}
            className="min-h-10 cursor-not-allowed items-start gap-2.5 px-2.5 py-2 text-ui-base text-foreground-subtlest data-[highlighted]:text-foreground-subtlest"
            onSelect={(event) => event.preventDefault()}
          >
            {content}
          </DropdownMenuItem>
        );
      }

      return (
        <DropdownMenuRadioItem
          key={itemKey}
          {...commonProps}
          value={item.value}
          className={cn(
            "items-start gap-2.5 pl-2.5 pr-8 text-ui-base",
            subtitleText ? "min-h-12 py-2" : "min-h-9 items-center py-1.5",
          )}
          onPointerDown={(event) => {
            selectGestureShiftRef.current = event.shiftKey;
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              selectGestureShiftRef.current = event.shiftKey;
            }
          }}
          onSelect={(event) => {
            if (onMultiSelectToggle && selectGestureShiftRef.current) {
              event.preventDefault();
              selectGestureShiftRef.current = false;
              onMultiSelectToggle(item.value);
              return;
            }
            selectGestureShiftRef.current = false;
            handleModelValueChange(item.value);
            handlePopoverOpenChange(false);
          }}
        >
          {content}
        </DropdownMenuRadioItem>
      );
    },
    [
      handleModelValueChange,
      handlePopoverOpenChange,
      isItemLocked,
      lockReasonMessage,
      multiSelectValues,
      normalizedValue,
      onMultiSelectToggle,
    ],
  );

  const renderModelItems = useCallback(
    (items: readonly ModelSelectGroupItem[]) => (
      <DropdownMenuRadioGroup value={normalizedValue}>
        {items.map((item) => renderModelItem(item))}
      </DropdownMenuRadioGroup>
    ),
    [normalizedValue, renderModelItem],
  );

  const renderGroupLabel = useCallback(
    (group: ModelSelectGroup, options: { mutedLabel?: boolean } = {}) => (
      <span className="min-w-0 flex-1 items-center gap-1.5 text-left inline-flex">
        <ProviderMark logo={group.logo} label={group.label} className="size-4" />
        <span
          className={cn(
            "min-w-0 whitespace-normal break-words text-ui-base",
            options.mutedLabel && "text-foreground-subtle",
          )}
          title={group.label}
        >
          {group.label}
        </span>
        {group.labelBadge ? (
          <span className={MODEL_CONFIG_SELECT_BADGE_CLASS_NAME}>{group.labelBadge}</span>
        ) : null}
        {group.residentLabel ? (
          <span
            className={MODEL_CONFIG_SELECT_RESIDENT_BADGE_CLASS_NAME}
            data-testid="model-group-resident"
            title={group.residentTitle ?? "Loaded in memory"}
          >
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            {group.residentLabel}
          </span>
        ) : null}
      </span>
    ),
    [],
  );

  const renderProviderConnectionHeader = useCallback(
    (group: ModelSelectGroup) => {
      const options = group.connectionOptions ?? [];
      if (options.length > 0) {
        const selectedOptionKey = group.selectedOptionKey ?? options[0]?.key;
        const selectedConnection =
          options.find((option) => option.key === selectedOptionKey) ?? options[0];
        return (
          <div className="flex min-h-8 items-center gap-2 px-2 py-1">
            <ProviderMark logo={group.logo} label={group.label} className="size-4" />
            <span
              className="min-w-0 flex-1 truncate text-left text-ui-sm font-medium text-foreground-subtlest"
              title={group.label}
            >
              {group.label}
            </span>
            <Select
              value={selectedOptionKey}
              onValueChange={(nextKey) => {
                const option = options.find((candidate) => candidate.key === nextKey);
                if (!option) {
                  return;
                }
                // After switching the connection method, the external model menu must be kept so users can continue choosing a model after the update.
                onConnectionValueChange?.(option);
              }}
            >
              <SelectTrigger
                size="xs"
                variant="outline"
                className="min-w-0 shrink-0 gap-0.5 rounded-md pr-1.5 text-ui-sm text-foreground-subtle [&_svg]:size-3"
                data-testid={testId(TID_CHAT_MODEL_SELECT_GROUP, group.key)}
                data-model-provider-key={group.key}
                onPointerDown={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                <span className="max-w-28 truncate">
                  {selectedConnection?.badgeLabel ?? selectedConnection?.label ?? group.label}
                </span>
              </SelectTrigger>
              <SelectContent
                align="end"
                position="popper"
                className="w-max min-w-40 max-w-72"
                onCloseAutoFocus={(event) => event.preventDefault()}
              >
                {options.map((option) => (
                  <SelectItem
                    key={option.key}
                    value={option.key}
                    data-model-connection-option={option.key}
                  >
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        );
      }

      return null;
    },
    [onConnectionValueChange],
  );

  const renderedFooterActions = useMemo<ModelSelectFooterAction[]>(() => {
    const actions = [...footerActions];
    if (showManageModelsAction && manageModelsLabel) {
      actions.push({
        key: "manage-models",
        label: manageModelsLabel,
        onSelect: onManageModels,
      });
    }
    return actions;
  }, [footerActions, manageModelsLabel, onManageModels, showManageModelsAction]);

  const currentGroup = modelGroups.find((group) =>
    group.items.some((item) => item.value === normalizedValue),
  );
  const currentItem = currentGroup?.items.find((item) => item.value === normalizedValue);

  const modelTrigger = (
    <DropdownMenuTrigger asChild>
      <Button
        type="button"
        variant="ghost"
        size="default"
        disabled={disabled}
        data-chat-toolbar-popover-trigger="true"
        data-testid={triggerTestId}
        data-model-current-value={normalizedValue}
        aria-label={triggerAriaLabel}
        onClick={guideTooltipOpen ? onGuideTooltipDismiss : undefined}
        className={cn(
          "w-fit justify-between gap-1 rounded-lg pl-2 pr-1.5 text-ui-base whitespace-nowrap",
          triggerClassName,
        )}
      >
        <span
          className={cn(
            "pointer-events-none flex size-4 shrink-0 items-center justify-center",
            triggerIconClassName,
          )}
        >
          {normalizedValue ? (
            <ModelMark
              label={currentItem?.name ?? currentTriggerLabel ?? currentGroup?.label ?? "Orvlet"}
              providerLabel={currentItem?.providerLabel ?? currentGroup?.label}
              logo={currentItem?.providerLogo ?? currentGroup?.logo}
              className="size-4"
            />
          ) : (
            <Cpu className="size-3.5 text-foreground-subtle" aria-hidden="true" />
          )}
        </span>
        <span className={triggerLabelClassName} title={currentTriggerTitle}>
          {/* An empty label (the model list is still loading) renders nothing, so the first real
              label appears without rolling in from a placeholder. */}
          {currentTriggerLabel ? (
            <RollingToolbarLabel
              label={currentTriggerLabel}
              prefix={pending ? undefined : triggerLabelPrefix}
              prefixClassName={triggerLabelPrefixClassName}
              value={pending ? undefined : triggerLabelValue}
              valueClassName={triggerLabelValueClassName}
            />
          ) : null}
        </span>
        {triggerBadge}
        {pending ? (
          <LoaderIcon className="pointer-events-none size-3.5 animate-spin text-foreground" />
        ) : null}
        {!pending && (
          <ChevronDownIcon
            className={cn(
              "pointer-events-none size-3.5 text-foreground-subtle",
              indicatorClassName,
            )}
          />
        )}
      </Button>
    </DropdownMenuTrigger>
  );

  return (
    <DropdownMenu open={open} onOpenChange={handlePopoverOpenChange}>
      {tooltipTitle ? (
        <ControlHintTooltip
          title={guideTooltipOpen && guideTooltipTitle ? guideTooltipTitle : tooltipTitle}
          shortcut={guideTooltipOpen ? undefined : shortcutLabel}
          triggerRef={triggerRef}
          open={open ? false : guideTooltipOpen ? true : undefined}
          className={guideTooltipOpen ? "bg-background py-0.5 pr-0.5 pl-2" : undefined}
        >
          {modelTrigger}
        </ControlHintTooltip>
      ) : (
        modelTrigger
      )}
      {open ? (
        <DropdownMenuContent
          className={cn(
            "p-1.5",
            shouldShowProviderLevel
              ? "w-max min-w-[23rem] max-w-[min(28rem,calc(100vw-2rem))]"
              : "w-max min-w-[23rem] max-w-[min(28rem,var(--radix-dropdown-menu-content-available-width))] max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto",
          )}
          align={contentAlign}
          side={contentSide}
          sideOffset={12}
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (!focusSelectorOnClose) {
              // No chat input box can be restored in Automations; this preserves Radix's behavior,
              // Let keyboard focus return to the trigger instead of calling preventDefault on the body.
              return;
            }
            event.preventDefault();
            if (
              !shouldRestoreChatInputFocusAfterPickerClose({
                isCoarseTouchDevice: isCoarseTouchDevice(),
              })
            ) {
              return;
            }
            // The chat input box's data-testid is on the contenteditable, not the parent element.
            // here and mode The selector keeps the same entrance to avoid losing the focus after closing the model ball layer and not finding the entrance box.
            const input = document.querySelector<HTMLElement>(focusSelectorOnClose);
            input?.focus();
          }}
        >
          {enableSearch && hasSelectableModel ? (
            <div
              className="-mx-1.5 -mt-1.5 mb-1.5 flex items-center gap-2 border-b border-border/70 px-3 py-1.5"
              data-model-search="true"
            >
              <Search className="size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Letters belong to the field, not to the menu's type-ahead; arrows, Escape and Tab keep working.
                  if (!["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)) event.stopPropagation();
                }}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-7 w-full bg-transparent text-ui-base text-foreground outline-none placeholder:text-foreground-subtlest"
                data-testid="model-picker-search"
              />
            </div>
          ) : null}
          {searching ? (
            <>
              {typedSelections.map((entry) => (
                <DropdownMenuItem
                  key={entry.value}
                  className="min-h-8 gap-2 px-2 text-ui-base"
                  data-model-typed-selection={entry.value}
                  onSelect={() => {
                    handleModelValueChange(entry.value);
                    handlePopoverOpenChange(false);
                  }}
                >
                  <ModelMark label={entry.name} className="size-4" />
                  <span className="min-w-0 flex-1 truncate">
                    {entry.name} · {entry.level}
                  </span>
                </DropdownMenuItem>
              ))}
              {typedSelections.length > 0 && searchedGroups.length > 0 ? <DropdownMenuSeparator /> : null}
              {searchedGroups.map(({ group, items, matchCount }) => (
                <Fragment key={group.key}>
                  <DropdownMenuLabel
                    className="flex min-h-7 items-center gap-1.5 px-2 py-1 text-ui-sm font-medium text-foreground-subtlest"
                    data-model-search-group={group.key}
                  >
                    <ProviderMark logo={group.logo} label={group.label} className="size-4" />
                    <span className="min-w-0 truncate">{group.label}</span>
                    <span className={MODEL_CONFIG_SELECT_BADGE_CLASS_NAME}>{matchCount}</span>
                  </DropdownMenuLabel>
                  {renderModelItems(items)}
                </Fragment>
              ))}
              {typedSelections.length === 0 && searchedGroups.length === 0 ? (
                <div className="px-2 py-2 text-ui-base text-foreground-subtle" data-model-search-empty="true">
                  {searchEmptyLabel}
                </div>
              ) : null}
            </>
          ) : null}
          {!searching && leadingItems !== undefined && leadingItems.length > 0 ? (
            <>
              {leadingItemsLabel ? (
                <DropdownMenuLabel
                  className="flex min-h-7 items-center px-2 py-1 text-ui-sm font-medium text-foreground-subtle"
                  data-model-leading-label="true"
                >
                  {leadingItemsLabel}
                </DropdownMenuLabel>
              ) : null}
              {renderModelItems(leadingItems)}
              {hasSelectableModel ? <DropdownMenuSeparator /> : null}
            </>
          ) : null}
          {searching
            ? null
            : hasSelectableModel && shouldShowProviderLevel
            ? modelGroups.map((group, index) => {
                const groupSeparator = shouldRenderModelGroupSeparator(
                  modelGroups[index - 1],
                  group,
                ) ? (
                  <DropdownMenuSeparator />
                ) : null;
                const groupSelected = isModelSelectGroupSelected(group, normalizedValue);
                const sectionHeading =
                  group.placement && group.placement !== modelGroups[index - 1]?.placement ? (
                    <DropdownMenuLabel
                      className="px-2 pt-2 pb-0.5 text-ui-sm font-medium text-foreground-subtle"
                      data-testid={testId("chat-model-select-section", group.placement)}
                    >
                      {MODEL_SELECT_PLACEMENT_LABELS[group.placement]}
                    </DropdownMenuLabel>
                  ) : null;
                // The current provider's models are one click away, not behind a submenu; the
                // other providers stay compact. Inline groups (harnesses) always render direct.
                if (group.directItems || groupSelected) {
                  return (
                    <Fragment key={group.key}>
                      {groupSeparator}
                      {sectionHeading}
                      <div>
                        <DropdownMenuLabel
                          className="flex min-h-8 items-center px-2 py-1"
                          data-testid={testId(TID_CHAT_MODEL_SELECT_GROUP, group.key)}
                          data-model-provider-key={group.key}
                          data-model-provider-selected={groupSelected ? "true" : undefined}
                        >
                          {renderGroupLabel(group)}
                        </DropdownMenuLabel>
                        {renderProviderConnectionHeader(group)}
                        <DropdownMenuRadioGroup
                          value={normalizedValue}
                          className="[&>[data-slot=dropdown-menu-radio-item]]:pl-4"
                        >
                          {group.items.map((item) => renderModelItem(item))}
                        </DropdownMenuRadioGroup>
                      </div>
                    </Fragment>
                  );
                }

                return (
                  <Fragment key={group.key}>
                    {groupSeparator}
                    {sectionHeading}
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger
                        className="min-h-8"
                        data-testid={testId(TID_CHAT_MODEL_SELECT_GROUP, group.key)}
                        data-model-provider-key={group.key}
                        data-model-provider-selected={groupSelected ? "true" : undefined}
                      >
                        {renderGroupLabel(group)}
                        {groupSelected ? (
                          <CheckIcon className="size-4 text-foreground-subtle" />
                        ) : null}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent
                        collisionPadding={8}
                        sideOffset={4}
                        className={cn(
                          "max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto",
                          // Fixed widths will cut the model name in advance; extend according to the content, and give the available space priority to the minimum width.
                          providerSubmenuClassName ??
                            "w-max min-w-[min(12rem,var(--radix-dropdown-menu-content-available-width))] max-w-(--radix-dropdown-menu-content-available-width)",
                        )}
                      >
                        {renderModelItems(group.items)}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  </Fragment>
                );
              })
            : hasSelectableModel
              ? modelGroups
                  .filter((group) => group.items.length > 0)
                  .map((group, index, flatGroups) => (
                    <Fragment key={group.key}>
                      {index > 0 ? <DropdownMenuSeparator /> : null}
                      {flatGroups.length > 1 || group.labelBadge || group.connectionOptions?.length ? (
                        <>
                          <DropdownMenuLabel
                            className="flex min-h-7 items-center px-2 py-1"
                            data-testid={testId(TID_CHAT_MODEL_SELECT_GROUP, group.key)}
                            data-model-provider-key={group.key}
                          >
                            {renderGroupLabel(group)}
                          </DropdownMenuLabel>
                          {renderProviderConnectionHeader(group)}
                        </>
                      ) : null}
                      <DropdownMenuRadioGroup value={normalizedValue}>
                        {group.items.map((item) => renderModelItem(item))}
                      </DropdownMenuRadioGroup>
                    </Fragment>
                  ))
              : null}
          {!searching && notReadyGroups && notReadyGroups.providers.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="min-h-8" data-testid="model-picker-not-ready">
                  {`${notReadyGroups.label} (${notReadyGroups.providers.length})`}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent collisionPadding={8} sideOffset={4} className="w-max min-w-64">
                  {notReadyGroups.providers.map((provider) => (
                    <DropdownMenuItem
                      key={provider.key}
                      className="min-h-8 gap-2 px-2"
                      data-testid="model-picker-not-ready-item"
                      data-model-provider-key={provider.key}
                      onSelect={() => {
                        handlePopoverOpenChange(false);
                        notReadyGroups.onPick();
                      }}
                    >
                      <ProviderMark label={provider.label} className="size-4" />
                      <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                      <span className="shrink-0 text-ui-sm text-foreground-subtle">{notReadyGroups.reasons[provider.reason]}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          ) : null}
          {!searching && multiSelectHint && hasSelectableModel ? (
            <div
              className="px-2 py-1 text-ui-xs text-foreground-subtlest"
              data-model-multi-select-hint="true"
            >
              {multiSelectHint}
            </div>
          ) : null}
          {renderedFooterActions.length > 0 ? (
            <div className="sticky bottom-0 z-10 bg-menu after:absolute after:left-0 after:top-full after:h-1.5 after:w-full after:bg-menu after:content-['']">
              {hasSelectableModel ? <DropdownMenuSeparator /> : null}
              {renderedFooterActions.map((action) => {
                const keyLower = action.key.toLowerCase();
                const FooterIcon = keyLower.includes("compare")
                  ? Scale
                  : keyLower.includes("manage")
                    ? SlidersHorizontal
                    : keyLower.includes("next-turn") || keyLower.includes("next_turn") || keyLower.includes("nextturn")
                      ? CornerDownRight
                      : Download;
                return (
                  <DropdownMenuItem
                    key={action.key}
                    className="min-h-8 gap-2.5 px-2.5 text-ui-base font-medium text-foreground-subtle data-[highlighted]:text-foreground"
                    data-model-footer-action={action.key}
                    data-model-footer-action-selected={action.selected ? "true" : undefined}
                    onSelect={(event) => {
                      if (action.keepOpen) event.preventDefault();
                      else handlePopoverOpenChange(false);
                      action.onSelect?.();
                    }}
                  >
                    <FooterIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{action.label}</span>
                    {action.selected ? <CheckIcon className="size-4 text-primary" /> : null}
                  </DropdownMenuItem>
                );
              })}
            </div>
          ) : null}
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
});
