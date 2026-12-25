// The task's advisor model (specs/advisor-model.md). Off by default; any configured model may be the
// advisor. The choice is sent as the v4 setAdvisorModel command; the owning agent validates and
// stores it and the snapshot's config.advisorModel shows the result.
import { LightbulbIcon } from "lucide-react";
import { useMemo } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { formatModelDisplayName, isExtensionModelProviderId } from "@orvlet/shared";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ModelMark, ProviderMark } from "@/components/ui/ModelMark.js";
import type { ProviderConfigObject } from "@orvlet/provider";

export interface AdvisorModelChoice {
  providerId: string;
  modelId: string;
}

const OFF = "off";
const SEPARATOR = "\u0000";

export function advisorChoiceValue(choice: AdvisorModelChoice): string {
  return `${choice.providerId}${SEPARATOR}${choice.modelId}`;
}

export function parseAdvisorChoiceValue(value: string): AdvisorModelChoice | null {
  const index = value.indexOf(SEPARATOR);
  if (value === OFF || index <= 0) return null;
  return { providerId: value.slice(0, index), modelId: value.slice(index + 1) };
}

/** Every configured model of every provider, grouped by provider (provider-neutral). */
export function advisorModelGroups(view: ModelSelectionView | null | undefined): Array<{
  providerId: string;
  label: string;
  logo?: ProviderConfigObject["logo"];
  models: AdvisorModelChoice[];
}> {
  if (!view) return [];
  return view.providers
    // Extension models answer only the task's own turns (specs/extensions-model-providers.md).
    .filter((provider) => provider.models.length > 0 && !isExtensionModelProviderId(provider.providerId))
    .map((provider) => ({
      providerId: provider.providerId,
      label: provider.providerName?.trim() || provider.providerId,
      logo: provider.config.logo ?? undefined,
      models: provider.models.map((model) => ({ providerId: provider.providerId, modelId: model.modelId })),
    }));
}

export function V4ComposerAdvisorPicker({
  modelSelectionView,
  advisorModel,
  disabled,
  onChange,
}: {
  modelSelectionView: ModelSelectionView | null | undefined;
  advisorModel: AdvisorModelChoice | undefined;
  disabled: boolean;
  onChange: (choice: AdvisorModelChoice | null) => void;
}) {
  const { intl } = useOrvletIntl();
  const groups = useMemo(() => advisorModelGroups(modelSelectionView), [modelSelectionView]);
  const currentName = advisorModel ? formatModelDisplayName(advisorModel.modelId) : null;
  const title = currentName
    ? intl.formatMessage({ id: "advisor.picker.titleOn" }, { model: currentName })
    : intl.formatMessage({ id: "advisor.picker.titleOff" });
  return (
    <DropdownMenu>
      <ControlHintTooltip title={title}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={title}
            data-testid="composer-advisor-picker"
            data-advisor={advisorModel ? advisorChoiceValue(advisorModel) : OFF}
            className="h-7 max-w-[10rem] gap-1 px-1.5 text-ui-sm text-foreground-subtle"
          >
            <LightbulbIcon
              className={advisorModel ? "size-4 text-foreground" : "size-4"}
              aria-hidden="true"
            />
            {currentName ? <span className="hidden truncate @md/composer:inline">{currentName}</span> : null}
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="end" className="max-h-[60vh] w-72 overflow-y-auto">
        <DropdownMenuLabel className="text-ui-sm font-normal text-foreground-subtle">
          {intl.formatMessage({ id: "advisor.picker.description" })}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={advisorModel ? advisorChoiceValue(advisorModel) : OFF}
          onValueChange={(value) => onChange(parseAdvisorChoiceValue(value))}
        >
          <DropdownMenuRadioItem value={OFF} data-testid="composer-advisor-off">
            {intl.formatMessage({ id: "advisor.picker.off" })}
          </DropdownMenuRadioItem>
          {groups.map((group) => (
            <div key={group.providerId}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
                <ProviderMark logo={group.logo} label={group.label} className="size-4" />
                <span className="min-w-0 truncate">{group.label}</span>
              </DropdownMenuLabel>
              {group.models.map((model) => (
                <DropdownMenuRadioItem
                  key={advisorChoiceValue(model)}
                  value={advisorChoiceValue(model)}
                  data-testid={`composer-advisor-option-${model.providerId}-${model.modelId}`}
                >
                  <ModelMark
                    label={formatModelDisplayName(model.modelId)}
                    providerLabel={group.label}
                    className="size-4"
                  />
                  <span className="truncate">{formatModelDisplayName(model.modelId)}</span>
                </DropdownMenuRadioItem>
              ))}
            </div>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
