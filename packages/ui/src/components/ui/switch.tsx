import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";

import { cn } from "../lib/utils.js";

function Switch({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default";
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "p-px peer group/switch relative inline-flex shrink-0 items-center rounded-full border transition-[color,background-color,border-color] after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:outline-offset-2 aria-invalid:ring-2 aria-invalid:ring-destructive/20 data-[size=default]:h-5 data-[size=default]:w-8.5 data-[size=sm]:h-4.5 data-[size=sm]:w-7.5 dark:aria-invalid:ring-destructive/40 data-checked:border-transparent dark:data-checked:border-brand/45 data-checked:bg-[var(--color-switch-track-checked,var(--color-primary))] data-unchecked:border-input-border data-unchecked:bg-[var(--color-switch-track)] data-disabled:cursor-not-allowed data-disabled:border-dashed data-disabled:border-input-border-hover data-disabled:data-unchecked:bg-[var(--color-switch-track-disabled)] data-disabled:data-checked:border-solid data-disabled:data-checked:border-primary/60 data-disabled:data-checked:bg-primary/45",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/32%)] ring-1 ring-black/20 transition-transform data-checked:ring-black/12 data-disabled:bg-[var(--color-switch-thumb-disabled)] data-disabled:shadow-none data-disabled:ring-0 group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3.5 group-data-[size=default]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=sm]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=default]/switch:data-unchecked:translate-x-0 group-data-[size=sm]/switch:data-unchecked:translate-x-0"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
