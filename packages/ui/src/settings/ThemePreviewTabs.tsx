import { THEME_APPEARANCES } from "@orvlet/shared/color-themes";
import { TabsList, TabsTrigger } from "@/components/ui/tabs.js";

export function ThemePreviewTabs({ label }: { label: string }) {
  return (
    <TabsList
      aria-label={label}
      className="inline-flex h-7 items-center gap-0.5 rounded-lg border border-input-border bg-sidebar p-0.5 group-data-horizontal/tabs:h-7 dark:bg-input"
    >
      {THEME_APPEARANCES.map((appearance) => (
        <TabsTrigger
          key={appearance}
          value={appearance}
          className="h-6 flex-none rounded-md border border-transparent bg-transparent px-2.5 text-ui-sm font-normal capitalize text-foreground-subtle transition-colors after:hidden hover:text-foreground focus-visible:relative focus-visible:z-10 focus-visible:outline-offset-0 group-data-[variant=default]/tabs-list:data-active:border-input-border group-data-[variant=default]/tabs-list:data-active:bg-card data-active:border-input-border data-active:bg-card data-active:font-medium data-active:text-foreground data-active:shadow-xs dark:group-data-[variant=default]/tabs-list:data-active:border-input-border-hover dark:group-data-[variant=default]/tabs-list:data-active:bg-card-selected dark:data-active:border-input-border-hover dark:data-active:bg-card-selected dark:data-active:[box-shadow:none]"
        >
          {appearance}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}
