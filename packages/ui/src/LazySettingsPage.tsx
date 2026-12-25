import { lazy, Suspense, type ComponentProps } from "react";
import type { SettingsPage as SettingsPageComponent } from "@/SettingsPage.js";

// Startup (row 1618, specs/performance-tracing.md): Settings is the largest part of the renderer and
// is not shown at launch. Loading it on first open keeps it out of the chunk every window parses.
const SettingsPageModule = lazy(async () => {
  const module = await import("@/SettingsPage.js");
  return { default: module.SettingsPage };
});

type SettingsPageProps = ComponentProps<typeof SettingsPageComponent>;

/** The Settings page, loaded on first use. The panel stays empty for the moment the chunk loads. */
export function LazySettingsPage(props: SettingsPageProps) {
  return (
    <Suspense fallback={<div className="h-full" aria-busy="true" />}>
      <SettingsPageModule {...props} />
    </Suspense>
  );
}
