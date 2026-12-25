import type { DiscoveredModel } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { formatBinaryBytes } from "@/settings/local-models/orvletEngineShared.js";
import { ModelFitBadge, modelFitInput } from "@/settings/local-models/ModelFitBadge.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function ModelServingBadges({ model, memoryTotalBytes }: { model: DiscoveredModel; memoryTotalBytes?: number }) {
  const { intl } = useOrvletIntl();
  const upstream = model.remoteHost ?? model.remoteModel;
  return (
    <>
      {memoryTotalBytes !== undefined && model.kind === "chat" && upstream === undefined ? (
        <ModelFitBadge fit={modelFitInput(model, memoryTotalBytes)} />
      ) : null}
      {model.loaded === true ? <Badge variant="secondary">{intl.formatMessage({ id: "settings.modelProvider.discovery.loaded" })}</Badge> : null}
      {model.loaded === true && model.vramBytes !== undefined ? (
        <Badge variant="outline" data-discovery-vram-bytes={model.vramBytes}>
          {formatBinaryBytes(model.vramBytes)} VRAM
        </Badge>
      ) : null}
      {upstream !== undefined ? (
        <Badge
          variant="secondary"
          title={intl.formatMessage({ id: "settings.modelProvider.discovery.remoteServedHelp" })}
          data-discovery-remote-served={upstream}
        >
          {intl.formatMessage(
            { id: "settings.modelProvider.discovery.remoteServed" },
            { host: model.remoteHost ?? "another host" },
          )}
        </Badge>
      ) : null}
    </>
  );
}
