// The live CSS side panel of the Browser pane (specs/browser-use.md, "Live CSS").
import { useState } from "react";
import { MousePointerClickIcon, SendIcon, XIcon } from "lucide-react";
import { TID_BROWSER_LIVE_CSS_PANEL } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  WEB_ELEMENT_COMPUTED_STYLE_PROPERTIES,
  effectiveCssChanges,
  isSafeCssProperty,
  isSafeCssValue,
} from "@/lib/liveCss.js";
import type { LiveCssTweaksState } from "@/browser-use/useLiveCssTweaks.js";

function PropertyRow({
  property,
  value,
  changed,
  onChange,
}: {
  property: string;
  value: string;
  changed: boolean;
  onChange: (value: string) => void;
}) {
  const invalid = value.trim() !== "" && !isSafeCssValue(value);
  return (
    <label className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-2">
      <span className={cn("truncate font-mono text-ui-xs", changed ? "text-brand" : "text-foreground-subtle")}>{property}</span>
      <Input
        size="sm"
        className={cn("h-6 font-mono text-ui-xs", invalid && "border-destructive")}
        value={value}
        spellCheck={false}
        aria-invalid={invalid}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

export function BrowserLiveCssPanel({ state, onClose }: { state: LiveCssTweaksState; onClose: () => void }) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const [newProperty, setNewProperty] = useState("");
  const [newValue, setNewValue] = useState("");
  const { selected } = state;
  const valueOf = (property: string) =>
    selected?.changes.find((change) => change.property === property)?.after ??
    selected?.payload.computedStyles?.[property] ??
    "";
  const changedProperties = new Set(selected ? effectiveCssChanges(selected.changes).map((change) => change.property) : []);
  const extraProperties = (selected?.changes ?? [])
    .map((change) => change.property)
    .filter((property) => !(WEB_ELEMENT_COMPUTED_STYLE_PROPERTIES as readonly string[]).includes(property));

  const addProperty = () => {
    const property = newProperty.trim().toLowerCase();
    if (!selected || !isSafeCssProperty(property) || !isSafeCssValue(newValue)) {
      toast(t("browser.liveCss.invalid"), { variant: "warning" });
      return;
    }
    state.setProperty(selected.selector, property, newValue);
    setNewProperty("");
    setNewValue("");
  };

  return (
    <aside
      className="flex w-80 shrink-0 flex-col border-l border-border bg-panel"
      data-testid={TID_BROWSER_LIVE_CSS_PANEL}
      aria-label={t("browser.liveCss.title")}
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="flex-1 text-ui-base font-medium text-foreground">{t("browser.liveCss.title")}</span>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={t("browser.liveCss.close")} onClick={onClose}>
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-col gap-2 border-b border-border px-3 py-2">
        <p className="text-ui-xs text-foreground-subtle">{t("browser.liveCss.description")}</p>
        <Button type="button" variant={state.isSelecting ? "secondary" : "outline"} size="sm" onClick={() => void state.selectElement()}>
          <MousePointerClickIcon className="size-3.5" />
          {state.isSelecting ? t("browser.liveCss.selecting") : t("browser.liveCss.select")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {selected ? (
          <div className="flex flex-col gap-1.5">
            <div className="truncate text-ui-sm font-medium text-foreground">{selected.label}</div>
            <div className="mb-1 break-all font-mono text-ui-xs text-foreground-subtlest">{selected.selector}</div>
            {[...WEB_ELEMENT_COMPUTED_STYLE_PROPERTIES, ...extraProperties].map((property) => (
              <PropertyRow
                key={property}
                property={property}
                value={valueOf(property)}
                changed={changedProperties.has(property)}
                onChange={(value) => state.setProperty(selected.selector, property, value)}
              />
            ))}
            <form
              className="mt-2 grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                addProperty();
              }}
            >
              <Input
                size="sm"
                className="h-6 font-mono text-ui-xs"
                value={newProperty}
                placeholder={t("browser.liveCss.propertyPlaceholder")}
                aria-label={t("browser.liveCss.propertyPlaceholder")}
                spellCheck={false}
                onChange={(event) => setNewProperty(event.target.value)}
              />
              <Input
                size="sm"
                className="h-6 font-mono text-ui-xs"
                value={newValue}
                placeholder={t("browser.liveCss.valuePlaceholder")}
                aria-label={t("browser.liveCss.valuePlaceholder")}
                spellCheck={false}
                onChange={(event) => setNewValue(event.target.value)}
              />
              <Button type="submit" variant="ghost" size="sm" className="col-span-2 justify-start">
                {t("browser.liveCss.addProperty")}
              </Button>
            </form>
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">{t("browser.liveCss.noElement")}</p>
        )}
      </div>
      {state.edits.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border px-3 py-2">
          <div className="text-ui-xs text-foreground-subtle">
            {t("browser.liveCss.edited", { count: String(state.changedCount) })}
          </div>
          <div className="flex max-h-24 flex-col overflow-y-auto">
            {state.edits.map((edit) => (
              <button
                key={edit.selector}
                type="button"
                className={cn(
                  "truncate rounded px-1 text-left text-ui-xs hover:bg-surface-hover",
                  edit.selector === selected?.selector ? "text-foreground" : "text-foreground-subtle",
                )}
                onClick={() => state.selectSelector(edit.selector)}
              >
                {edit.label}
              </button>
            ))}
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={state.reset}>
              {t("browser.liveCss.reset")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={state.changedCount === 0}
              onClick={() => {
                if (state.sendChanges() > 0) toast(t("browser.liveCss.sent"));
              }}
            >
              <SendIcon className="size-3.5" />
              {t("browser.liveCss.send")}
            </Button>
          </div>
        </div>
      ) : null}
    </aside>
  );
}
