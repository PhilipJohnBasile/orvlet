import type {
  ResourceUsageGpuMemorySnapshot,
  ResourceUsageGpuMemoryUnavailableReason,
} from "@orvlet/shared";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.js";
import { useOrvletIntl } from "@/i18n/index.js";
import { formatBytes } from "./resourceUsageView.js";

const UNAVAILABLE_REASON_IDS: Record<ResourceUsageGpuMemoryUnavailableReason, string> = {
  "unsupported-platform": "resourceManager.gpuUnavailable.unsupportedPlatform",
  "no-supported-device": "resourceManager.gpuUnavailable.noDevice",
  "probe-failed": "resourceManager.gpuUnavailable.probeFailed",
  "device-identity-unavailable": "resourceManager.gpuUnavailable.deviceIdentity",
  "metrics-unavailable": "resourceManager.gpuUnavailable.metrics",
  "invalid-measurement": "resourceManager.gpuUnavailable.invalidMeasurement",
};

export interface GpuMemoryTabProps {
  snapshot?: ResourceUsageGpuMemorySnapshot;
  error: string | null;
}

export function GpuMemoryTab({ snapshot, error }: GpuMemoryTabProps) {
  const { intl } = useOrvletIntl();

  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="resource-manager-gpu-content">
      {error ? (
        <div
          className="rounded-xl border border-destructive/30 bg-card px-4 py-3 text-ui-sm text-destructive"
          data-testid="resource-manager-error"
        >
          {error}
        </div>
      ) : null}
      <Card
        data-testid="resource-manager-gpu-snapshot"
        data-status={snapshot?.status ?? "unavailable"}
      >
        <CardHeader>
          <CardTitle>{intl.formatMessage({ id: "resourceManager.gpuMemory" })}</CardTitle>
          <CardDescription>
            {intl.formatMessage({ id: "resourceManager.gpuMeasurementsDescription" })}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {snapshot ? (
            <div data-sampled-at={snapshot.sampledAt}>
              {snapshot.devices.length > 0 ? (
                <div className="flex flex-col gap-3">
                  {snapshot.devices.map((device, index) => (
                    <article
                      className="rounded-lg border border-border bg-background px-4 py-3"
                      data-testid="resource-manager-gpu-device"
                      data-device-id={device.deviceId ?? ""}
                      key={device.deviceId ?? `${device.model ?? "unidentified-gpu"}-${index}`}
                    >
                      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                        <h2
                          className="text-ui-sm font-medium"
                          data-testid="resource-manager-gpu-model"
                        >
                          {device.model ??
                            intl.formatMessage({ id: "resourceManager.gpuDeviceUnidentified" })}
                        </h2>
                        {device.coreCount ? (
                          <span className="text-ui-xs text-foreground-subtle">
                            {intl.formatMessage(
                              { id: "resourceManager.gpuCoreCount" },
                              { count: device.coreCount },
                            )}
                          </span>
                        ) : null}
                      </header>
                      {device.status === "available" &&
                      device.activeBytes !== null &&
                      device.allocatedBytes !== null ? (
                        <dl className="mt-3 grid gap-2 text-ui-sm sm:grid-cols-2">
                          <div>
                            <dt className="text-foreground-subtle">
                              {intl.formatMessage({ id: "resourceManager.gpuActiveMemory" })}
                            </dt>
                            <dd
                              className="font-medium tabular-nums"
                              data-testid="resource-manager-gpu-active-bytes"
                              data-value-bytes={device.activeBytes}
                            >
                              {formatBytes(device.activeBytes)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-foreground-subtle">
                              {intl.formatMessage({ id: "resourceManager.gpuAllocatedMemory" })}
                            </dt>
                            <dd
                              className="font-medium tabular-nums"
                              data-testid="resource-manager-gpu-allocated-bytes"
                              data-value-bytes={device.allocatedBytes}
                            >
                              {formatBytes(device.allocatedBytes)}
                            </dd>
                          </div>
                        </dl>
                      ) : (
                        <p
                          className="mt-3 text-ui-sm text-foreground-subtle"
                          data-testid="resource-manager-gpu-device-unavailable"
                        >
                          {intl.formatMessage({
                            id: UNAVAILABLE_REASON_IDS[
                              device.unavailableReason ?? "metrics-unavailable"
                            ],
                          })}
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              ) : (
                <p
                  className="text-ui-sm text-foreground-subtle"
                  data-testid="resource-manager-gpu-unavailable"
                >
                  {snapshot.unavailableReason
                    ? intl.formatMessage({ id: UNAVAILABLE_REASON_IDS[snapshot.unavailableReason] })
                    : intl.formatMessage({ id: "resourceManager.gpuUnavailable.noReadings" })}
                </p>
              )}
              {snapshot.sharedSystemCapacityBytes !== null ? (
                <p className="mt-4 text-ui-sm" data-testid="resource-manager-gpu-shared-capacity">
                  <span className="text-foreground-subtle">
                    {intl.formatMessage({ id: "resourceManager.gpuSharedCapacity" })}:{" "}
                  </span>
                  <span
                    className="font-medium tabular-nums"
                    data-value-bytes={snapshot.sharedSystemCapacityBytes}
                  >
                    {formatBytes(snapshot.sharedSystemCapacityBytes)}
                  </span>
                </p>
              ) : null}
            </div>
          ) : (
            <p
              className="text-ui-sm text-foreground-subtle"
              data-testid="resource-manager-gpu-unavailable"
            >
              {intl.formatMessage({ id: "resourceManager.gpuUnavailable.noSnapshot" })}
            </p>
          )}
          <p className="text-ui-xs text-foreground-subtle">
            {intl.formatMessage({ id: "resourceManager.gpuSharedMemoryLimit" })}
          </p>
          {snapshot?.source === "macos-agx-ioregistry-best-effort" ? (
            <p className="text-ui-xs text-foreground-subtle">
              {intl.formatMessage({ id: "resourceManager.gpuIoregistryLimit" })}
            </p>
          ) : null}
        </CardContent>
      </Card>
    </section>
  );
}
