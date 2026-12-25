import { SkeletonLines } from "@/components/ui/skeleton.js";
import { useMemo, type ReactNode } from "react";
import type { OrvletTaskTokenUsageResult } from "@orvlet/shared";
import { formatCostSummary, type summarizeRecordedCosts } from "@orvlet/shared/model-cost";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import { ServiceProvider, useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useSettings } from "@/hooks/useSettingService.js";
import {
  describeServingModelEndpoints,
  servedModelText,
  type EndpointProviderSource,
  type ServingModelEndpoint,
} from "@/lib/servingModelEndpoints.js";
import {
  describeTranscriptEncryption,
  describeTranscriptRetention,
  useSessionStorageFacts,
  type DisclosureMessage,
  type SessionStorageFacts,
} from "@/task-cost/sessionStorageDisclosure.js";

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

async function copyText(label: string, value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
  } catch (error) {
    logger.warn("[SessionInfoDialog] Copying failed", {
      label,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function InfoRow({
  label,
  value,
  copyLabel,
  copyValue,
  testId,
}: {
  label: string;
  value: ReactNode;
  copyLabel?: string;
  copyValue?: string | null;
  testId: string;
}) {
  return (
    <div className="flex items-start gap-3 border-b border-border py-2 last:border-b-0" data-session-info-row={testId}>
      <dt className="w-28 shrink-0 text-ui-sm text-foreground-subtle">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-ui-base text-foreground" data-session-info-value={testId}>
        {value}
      </dd>
      {copyLabel && copyValue ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={copyLabel}
          data-session-info-copy={testId}
          onClick={() => void copyText(testId, copyValue)}
        >
          {copyLabel}
        </Button>
      ) : null}
    </div>
  );
}

type Translate = (id: string, values?: Record<string, string>) => string;

/** Where one serving model's requests went, in the words of the "Model requests" row. */
function endpointText(t: Translate, endpoint: ServingModelEndpoint): string {
  const address = endpoint.address ?? "";
  switch (endpoint.kind) {
    case "this-mac":
      return t("chat.sessionInfo.endpoint.thisMac", { address });
    case "engine":
      return t("chat.sessionInfo.endpoint.engine");
    case "local-network":
      return t("chat.sessionInfo.endpoint.localNetwork", { address });
    case "cloud":
      return t("chat.sessionInfo.endpoint.cloud", { address });
    case "cloud-through-local":
      return t("chat.sessionInfo.endpoint.cloudThroughLocal", { address });
    case "not-configured":
      return t("chat.sessionInfo.endpoint.notConfigured");
    case "remote-host":
      return t("chat.sessionInfo.endpoint.remoteHost");
    case "pending":
      return t("common.loading");
    case "unknown":
      return t("chat.sessionInfo.endpoint.unknown");
  }
}

/** The panel body for the task usage the dialog read (or failed to read). */
export function SessionInfoDetails({
  taskId,
  usage,
  summary,
  loading,
  error,
  contextWindow,
  remote = false,
  providers = "unavailable",
  workOffline = null,
  storage = null,
}: {
  /** A remote workspace: the storage path is on the remote host. */
  remote?: boolean;
  taskId: string | null;
  usage: OrvletTaskTokenUsageResult | null;
  summary: ReturnType<typeof summarizeRecordedCosts> | null;
  loading: boolean;
  error: string | null;
  contextWindow?: { usedTokens: number; maxTokens: number } | null;
  /** This Mac's provider settings, which say where each serving model's requests went. */
  providers?: EndpointProviderSource;
  /** This Mac's Work offline setting; null while it is unknown. */
  workOffline?: boolean | null;
  /** This Mac's retention and encryption configuration; null while it is unknown. */
  storage?: SessionStorageFacts | null;
}) {
  const { intl } = useOrvletIntl();
  const t: Translate = (id, values) => intl.formatMessage({ id }, values);
  const none = "—";
  if (!taskId) {
    return <p className="text-ui-base text-foreground-subtle">{t("chat.sessionInfo.noTask")}</p>;
  }
  if (error) {
    return (
      <p className="text-ui-base text-destructive" role="alert">
        {t("chat.sessionInfo.failed", { error })}
      </p>
    );
  }
  if (!usage && loading) {
    return <SkeletonLines widths={[80, 60, 70]} label={t("common.loading")} />;
  }
  const counts = usage?.messageCounts;
  return (
    <dl className="rounded-md border border-border px-3" data-session-info="">
      <InfoRow
        testId="storage"
        label={t("chat.sessionInfo.storedIn")}
        value={
          usage?.storagePath ? (
            <span className="break-all font-mono text-ui-sm">
              {remote ? `${t("chat.sessionInfo.onRemoteHost")} ` : ""}
              {usage.storagePath}
            </span>
          ) : (
            none
          )
        }
        copyLabel={t("chat.sessionInfo.copy")}
        copyValue={usage?.storagePath ?? null}
      />
      <InfoRow
        testId="id"
        label={t("chat.sessionInfo.taskId")}
        value={<span className="break-all font-mono text-ui-sm">{taskId}</span>}
        copyLabel={t("chat.sessionInfo.copy")}
        copyValue={taskId}
      />
      <InfoRow
        testId="messages"
        label={t("chat.sessionInfo.messages")}
        value={
          counts
            ? t("chat.sessionInfo.messageCounts", {
                total: integerFormat.format(counts.user + counts.assistant),
                user: integerFormat.format(counts.user),
                assistant: integerFormat.format(counts.assistant),
              })
            : none
        }
      />
      <InfoRow
        testId="tokens"
        label={t("chat.sessionInfo.tokens")}
        value={
          usage ? (
            <span className="tabular-nums">
              {t("chat.sessionInfo.tokenCounts", {
                input: integerFormat.format(usage.inputTokens),
                cached: integerFormat.format(usage.cacheReadTokens),
                output: integerFormat.format(usage.outputTokens),
                requests: integerFormat.format(usage.modelRequestCount),
              })}
              {contextWindow ? (
                <span className="block text-ui-sm text-foreground-subtle">
                  {t("chat.sessionInfo.contextWindow", {
                    used: integerFormat.format(contextWindow.usedTokens),
                    max: integerFormat.format(contextWindow.maxTokens),
                  })}
                </span>
              ) : null}
            </span>
          ) : (
            none
          )
        }
      />
      <InfoRow
        testId="cost"
        label={t("chat.sessionInfo.cost")}
        value={summary ? <span className="tabular-nums">{formatCostSummary(summary)}</span> : none}
      />
      <InfoRow
        testId="models"
        label={t("chat.sessionInfo.modelRequests")}
        value={<ServingModelsValue t={t} usage={usage} providers={providers} remote={remote} none={none} />}
      />
      <InfoRow
        testId="offline"
        label={t("chat.sessionInfo.workOffline")}
        value={
          workOffline === null
            ? none
            : t(workOffline ? "chat.sessionInfo.workOfflineOn" : "chat.sessionInfo.workOfflineOff")
        }
      />
      <InfoRow
        testId="retention"
        label={t("chat.sessionInfo.retention")}
        value={disclosureText(t, describeTranscriptRetention(storage, remote), none)}
      />
      <InfoRow
        testId="encryption"
        label={t("chat.sessionInfo.encryption")}
        value={disclosureText(t, describeTranscriptEncryption(storage, remote), none)}
      />
    </dl>
  );
}

function disclosureText(t: Translate, messages: DisclosureMessage[] | null, none: string): string {
  return messages ? messages.map((message) => t(message.id, message.values)).join(" ") : none;
}

/** The "Model requests" row: one line per serving model with the endpoint its requests went to. */
function ServingModelsValue({
  t,
  usage,
  providers,
  remote,
  none,
}: {
  t: Translate;
  usage: OrvletTaskTokenUsageResult | null;
  providers: EndpointProviderSource;
  remote: boolean;
  none: string;
}) {
  const models = usage?.models;
  const endpoints = useMemo(
    () => (models ? describeServingModelEndpoints({ models, providers, remote }) : null),
    [models, providers, remote],
  );
  if (!endpoints) return <>{none}</>;
  if (endpoints.length === 0) {
    return <span className="text-ui-sm text-foreground-subtle">{t("chat.sessionInfo.noModelRequests")}</span>;
  }
  const childAgents = usage?.agents?.some((agent) => agent.depth > 0) === true;
  return (
    <>
      <ul className="space-y-1">
        {endpoints.map((endpoint) => {
          const served = servedModelText(endpoint, t("chat.sessionInfo.unknownServedModel"));
          return (
          <li
            key={`${endpoint.providerId}\u0000${endpoint.modelId}`}
            data-session-info-model=""
            data-provider-id={endpoint.providerId}
            data-model-id={endpoint.modelId}
            // JSON, so an ID with a comma stays one ID; null is an unknown (not plain) reported model.
            data-served-model-ids={endpoint.servedModelIds.length > 0 ? JSON.stringify(endpoint.servedModelIds) : undefined}
            data-endpoint-kind={endpoint.kind}
          >
            <span className="block">
              {t("chat.sessionInfo.modelRequestLine", {
                provider: endpoint.providerLabel,
                model: served ?? endpoint.modelId,
                requests:
                  endpoint.requestCount === 1
                    ? t("chat.sessionInfo.requestCountOne")
                    : t("chat.sessionInfo.requestCountMany", {
                        count: integerFormat.format(endpoint.requestCount),
                      }),
              })}
            </span>
            {served ? (
              <span className="block text-ui-sm text-foreground-subtle" data-session-info-configured-model="">
                {t("chat.sessionInfo.configuredModel", { model: endpoint.modelId })}
              </span>
            ) : null}
            <span className="block text-ui-sm text-foreground-subtle" data-session-info-endpoint="">
              {endpointText(t, endpoint)}
            </span>
          </li>
          );
        })}
      </ul>
      {childAgents ? (
        <span className="mt-1 block text-ui-sm text-foreground-subtle">{t("chat.sessionInfo.childAgentsNote")}</span>
      ) : null}
    </>
  );
}

/**
 * The facts `/session` reads from this Mac rather than from the task's agent: the provider settings
 * of the window's own Host and the Work offline setting. Mounted only while the dialog is open, under
 * the base (local Host) services so a remote tab never answers for this Mac.
 */
function SessionInfoThisMacDetails({
  temporary,
  ...props
}: Omit<Parameters<typeof SessionInfoDetails>[0], "providers" | "workOffline" | "storage"> & { temporary: boolean }) {
  const { providerSettingsService } = useServices();
  const providerRead = useProviderSettingsServiceView(providerSettingsService);
  const { settings } = useSettings();
  const storage = useSessionStorageFacts(settings, temporary);
  const providers = useMemo<EndpointProviderSource>(() => {
    if (props.remote) return "unavailable";
    if (providerRead.state.status === "ready") {
      return providerRead.state.view.providers.map((provider) => ({
        providerId: provider.providerId,
        providerName: provider.providerName,
        templateId: provider.templateId,
        config: provider.effectiveConfig,
      }));
    }
    return providerRead.state.status === "loading" ? "loading" : "unavailable";
  }, [props.remote, providerRead.state]);
  return (
    <SessionInfoDetails
      {...props}
      providers={providers}
      workOffline={settings ? settings.offlineMode === true : null}
      storage={storage}
    />
  );
}

function SessionInfoBody(
  props: Omit<Parameters<typeof SessionInfoDetails>[0], "providers" | "workOffline" | "storage"> & { temporary: boolean },
) {
  const baseServices = useBaseWorkspaceServices();
  return (
    <ServiceProvider services={baseServices}>
      <SessionInfoThisMacDetails {...props} />
    </ServiceProvider>
  );
}

/**
 * `/session` (specs/model-cost-and-budgets.md): where the task is stored, its ID, message counts,
 * tokens, cost, where its model requests went, whether Work offline is on, and how this Mac retains
 * and encrypts the transcript, in one local panel.
 * Nothing is sent to the model.
 */
export function SessionInfoDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  taskId,
  contextWindow,
  refreshKey,
  remote = false,
  temporary = false,
}: {
  remote?: boolean;
  /** A temporary chat (specs/temporary-chat.md), deleted from this Mac when it closes. */
  temporary?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  contextWindow?: { usedTokens: number; maxTokens: number } | null;
  refreshKey?: unknown;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const { usage, summary, loading, error } = useTaskCostUsage({
    workspacePath,
    workspaceIdentity,
    taskId,
    refreshKey,
    enabled: open,
    sessionDetails: true,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-session-info-dialog="">
        <DialogHeader>
          <DialogTitle>{t("chat.sessionInfo.title")}</DialogTitle>
          <DialogDescription>{t("chat.sessionInfo.description")}</DialogDescription>
        </DialogHeader>
        <SessionInfoBody
          taskId={taskId}
          usage={usage}
          summary={summary}
          loading={loading}
          error={error}
          contextWindow={contextWindow}
          remote={remote}
          temporary={temporary}
        />
      </DialogContent>
    </Dialog>
  );
}
