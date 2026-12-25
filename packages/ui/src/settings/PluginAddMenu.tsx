import { useState } from "react";
import { ChevronDown, PackageIcon, Plus } from "lucide-react";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { PluginBundlesDialog } from "@/settings/PluginBundlesDialog.js";

/**
 * Add menu of the plugin views. There is no "Create plugin" item: it needed the plugin-creator
 * plugin, which Orvlet does not ship (specs/plugin-sources.md, "Bundled plugins").
 * `onCreateTask` is accepted for the callers' shape and not used. **Plugin bundles…** exports and
 * imports signed plugin files (specs/plugin-bundles.md).
 */
export function PluginAddMenu({
  onAddMarketplace,
  testId,
}: {
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onAddMarketplace: () => void;
  testId: string;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const baseServices = useOptionalBaseWorkspaceServices();
  const bundles = baseServices?.pluginBundleService;
  const pluginSync = baseServices?.pluginSyncService;
  const [bundlesOpen, setBundlesOpen] = useState(false);
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="default" data-testid={testId}>
          {intl.formatMessage({ id: "pluginCreator.add" })}
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="plugin-add-menu">
        <DropdownMenuItem
          data-testid="plugin-store-add-source-menu-item"
          onSelect={onAddMarketplace}
        >
          <Plus className="size-4" aria-hidden="true" />
          {intl.formatMessage({ id: "pluginCreator.addMarketplace" })}
        </DropdownMenuItem>
        {bundles && pluginSync && platform ? (
          <DropdownMenuItem data-testid="plugin-bundles-menu-item" onSelect={() => setBundlesOpen(true)}>
            <PackageIcon className="size-4" aria-hidden="true" />
            Plugin bundles…
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
    {bundles && pluginSync && platform ? (
      <PluginBundlesDialog
        open={bundlesOpen}
        onOpenChange={setBundlesOpen}
        bundles={bundles}
        pluginSync={pluginSync}
        platform={platform}
      />
    ) : null}
    </>
  );
}
