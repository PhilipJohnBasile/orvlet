import { useState, type KeyboardEvent } from "react";
import { Check, Search } from "lucide-react";
import { resolveThemeTokens, type ColorThemeId, type ThemeAppearance } from "@orvlet/shared/color-themes";
import { cn } from "@/components/lib/utils.js";
import { Tabs, TabsContent } from "@/components/ui/tabs.js";
import { THEME_CATALOG } from "@/lib/themeCatalog.js";
import { ThemePreviewTabs } from "@/settings/ThemePreviewTabs.js";
import { ThemeWorkspaceMiniature } from "@/settings/ThemeWorkspaceMiniature.js";

export const EXAMPLE_USER_THEME_JSON = JSON.stringify(
  {
    name: "My theme",
    light: { background: "#fbfbfb", foreground: "#1b1b1b", primary: "#1f5fbf", "primary-foreground": "#ffffff" },
    dim: { background: "#262c36", foreground: "#e6ebf2", primary: "#8cb6ff", "primary-foreground": "#131b2c" },
    dark: { background: "#101418", foreground: "#dde3ea", primary: "#8ab4ff", "primary-foreground": "#0b1020" },
  },
  null,
  2,
);

const CATEGORIES = ["All", "Core", "Adapted", "Seasonal"] as const;

function moveGalleryFocus(event: KeyboardEvent<HTMLButtonElement>) {
  const { key, currentTarget } = event;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
  const cards = Array.from(currentTarget.parentElement!.querySelectorAll("button"));
  const index = cards.indexOf(currentTarget);
  if (index < 0) return;
  event.preventDefault();
  const row = currentTarget.offsetTop;
  const column = currentTarget.offsetLeft;
  const direction = key === "ArrowUp" ? -1 : 1;
  const steps: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: cards.length - 1 };
  const position = steps[key];
  if (position !== undefined) {
    cards[(position + cards.length) % cards.length]?.focus();
    return;
  }
  const rows = [...new Set(cards.map((card) => card.offsetTop))];
  // In a single row, vertical keys still cycle through the results.
  if (rows.length === 1) {
    cards[(index + direction + cards.length) % cards.length]?.focus();
    return;
  }
  const targetRow = rows[(rows.indexOf(row) + direction + rows.length) % rows.length];
  const nearest = cards.filter((card) => card.offsetTop === targetRow)
    .sort((a, b) => Math.abs(a.offsetLeft - column) - Math.abs(b.offsetLeft - column))[0];
  nearest?.focus();
}

export function ColorThemeGallery({
  selectedTheme,
  appearance,
  overrideMessage,
  onSelect,
}: {
  selectedTheme: ColorThemeId;
  appearance: ThemeAppearance;
  overrideMessage?: string;
  onSelect: (id: ColorThemeId) => void;
}) {
  const [preview, setPreview] = useState<ThemeAppearance>();
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>("All");
  const [search, setSearch] = useState("");
  const [focused, setFocused] = useState<ColorThemeId>();
  const mode = preview ?? appearance;
  const query = search.trim().toLowerCase();
  const visible = THEME_CATALOG.filter(({ name, mood, category: group }) =>
    (category === "All" || group === category) && `${name} ${mood}`.toLowerCase().includes(query),
  );
  const tabbable = visible.find(({ id }) => id === focused)
    ?? visible.find(({ id }) => id === selectedTheme) ?? visible[0];
  return (
    <section className="flex flex-col gap-2.5 pt-2" aria-label="Color theme gallery">
      <Tabs value={mode} onValueChange={(value) => setPreview(value as ThemeAppearance)}>
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
          <h3 className="text-ui-lg font-medium text-foreground">Theme gallery</h3>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-xs text-foreground-subtle">Preview</span>
            <ThemePreviewTabs label="Gallery preview appearance" />
          </div>
        </div>
        <TabsContent value={mode} className="flex flex-col gap-2.5 pt-1.5" tabIndex={-1}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1" role="group" aria-label="Theme category">
              {CATEGORIES.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={category === item}
                  onClick={() => setCategory(item)}
                  className="h-7 rounded-lg border border-transparent bg-transparent px-2.5 text-ui-sm font-normal text-foreground-subtle hover:bg-surface-hover hover:text-foreground aria-pressed:border-input-border aria-pressed:bg-card-selected aria-pressed:font-semibold aria-pressed:text-foreground"
                >
                  {item}
                </button>
              ))}
            </div>
            <label className="flex h-7 min-w-0 items-center gap-1.5 rounded-lg border border-input-border bg-input px-2.5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring">
              <Search aria-hidden="true" className="size-3.5 text-foreground-subtle" />
              <input
                type="search"
                aria-label="Search themes"
                placeholder="Search themes…"
                className="min-w-0 bg-transparent text-ui-sm text-foreground outline-none placeholder:text-foreground-subtle"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
          </div>
          {overrideMessage ? <p className="text-ui-sm text-foreground-subtle">{overrideMessage}</p> : null}
          <div
            role="group"
            aria-label="Theme choices"
            data-testid="settings-color-theme-gallery"
            data-appearance={mode}
            className="relative grid grid-cols-[repeat(auto-fill,minmax(min(100%,10.5rem),1fr))] gap-2.5"
          >
            {visible.map(({ id, name, mood }) => {
              const selected = selectedTheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={selected}
                  tabIndex={id === tabbable?.id ? 0 : -1}
                  data-testid={`settings-theme-swatch-${id}`}
                  onFocus={() => setFocused(id)}
                  onKeyDown={moveGalleryFocus}
                  onClick={() => onSelect(id)}
                  className={cn(
                    "group min-w-0 overflow-hidden rounded-xl border bg-card text-left transition-colors",
                    selected ? "border-brand ring-1 ring-brand/30" : "border-card-border hover:border-input-border-hover",
                  )}
                >
                  <ThemeWorkspaceMiniature appearance={mode} tokens={resolveThemeTokens(id, undefined, mode)} />
                  <span
                    className={cn(
                      "flex items-start justify-between gap-1.5 border-t px-2.5 py-2 transition-colors",
                      selected ? "border-brand/35 bg-accent" : "border-card-border bg-card",
                    )}
                  >
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block truncate text-ui-base font-medium text-foreground">{name}</span>
                      <span className="line-clamp-2 min-h-[2.1rem] text-ui-xs leading-snug text-foreground-subtle" title={mood}>{mood}</span>
                    </span>
                    {selected ? (
                      <span
                        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-brand text-primary-foreground"
                        aria-hidden="true"
                      >
                        <Check className="size-2.5 stroke-[2.5]" />
                      </span>
                    ) : (
                      <span
                        className="mt-0.5 size-4 shrink-0 rounded-full border-[1.5px] border-input-border-hover bg-input transition-colors group-hover:border-foreground-subtle"
                        aria-hidden="true"
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          {visible.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No matching themes.</p> : null}
        </TabsContent>
      </Tabs>
    </section>
  );
}
