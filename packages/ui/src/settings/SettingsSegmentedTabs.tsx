import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs.js";

interface SettingsSegmentedTabItem<TValue extends string> {
  label: string;
  value: TValue;
}

/** Set the details page to share the compact section shift, to avoid multiple sets of the same level Tabs The vision. */
export function SettingsSegmentedTabs<TValue extends string>({
  items,
  value,
  onValueChange,
  variant = "segmented",
}: {
  items: readonly SettingsSegmentedTabItem<TValue>[];
  value: TValue;
  onValueChange: (value: TValue) => void;
  variant?: "segmented" | "flat";
}) {
  const flat = variant === "flat";
  return (
    <Tabs
      value={value}
      onValueChange={(nextValue) => onValueChange(nextValue as TValue)}
      className="gap-0"
    >
      <TabsList
        variant="default"
        className={
          flat
            ? "flex h-auto w-full justify-start gap-1 rounded-none border-b border-border bg-transparent p-0 pb-2.5 group-data-horizontal/tabs:h-auto"
            : "flex h-7 rounded-lg border border-input-border bg-surface p-0.5 dark:bg-input group-data-horizontal/tabs:h-7"
        }
      >
        {items.map((item) => (
          <TabsTrigger
            key={item.value}
            value={item.value}
            className={
              flat
                ? "h-7 flex-none rounded-lg border border-transparent bg-transparent px-2.5 text-ui-base font-normal text-foreground-subtle after:hidden hover:bg-surface-hover hover:text-foreground group-data-[variant=default]/tabs-list:data-active:border-input-border group-data-[variant=default]/tabs-list:data-active:bg-card-selected data-active:border-input-border data-active:bg-card-selected data-active:font-semibold data-active:text-foreground dark:group-data-[variant=default]/tabs-list:data-active:border-input-border dark:group-data-[variant=default]/tabs-list:data-active:bg-card-selected dark:data-active:border-input-border dark:data-active:bg-card-selected"
                : "h-6 flex-none rounded-md border-transparent bg-transparent px-2.5 text-ui-sm font-normal text-foreground-subtle after:hidden group-data-[variant=default]/tabs-list:data-active:border-input-border group-data-[variant=default]/tabs-list:data-active:bg-card data-active:border-input-border data-active:bg-card data-active:font-medium data-active:text-foreground data-active:shadow-xs dark:group-data-[variant=default]/tabs-list:data-active:border-input-border-hover dark:group-data-[variant=default]/tabs-list:data-active:bg-card-selected dark:data-active:border-input-border-hover dark:data-active:bg-card-selected dark:data-active:[box-shadow:none]"
            }
          >
            {item.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
