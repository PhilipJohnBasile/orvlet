import { useMemo } from "react";
import { isLocalNetworkHost } from "@orvlet/provider";
import {
  TID_SETTINGS_EGRESS_PROVIDER_ROW,
  TID_SETTINGS_EGRESS_SUMMARY,
  TID_SETTINGS_MODEL_IO_RETENTION_SWITCH,
  testId,
} from "@orvlet/shared";
import { Switch } from "@/components/ui/switch.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getProviderFormLabel } from "@/lib/providerSettingsFormTypes.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { InlineSavedTextRow } from "@/settings/InlineSavedTextRow.js";
import { validateHuggingFaceMirrorSetting, validatePacUrlSetting, validateSocks5Setting } from "@/settings/proxyFieldValidation.js";
import { ApprovalVerificationSettingsGroup } from "@/settings/ApprovalVerificationSettingsGroup.js";
import { AppLockSettingsGroupV153Row1025 } from "@/settings/AppLockSettingsGroupV153Row1025.js";
import { TrustedContactSettingsGroup } from "@/settings/TrustedContactSettingsGroup.js";
import { LinkPreviewSettingsGroup } from "@/settings/LinkPreviewSettingsGroup.js";
import { PromptInjectionSettingsGroup } from "@/settings/PromptInjectionSettingsGroup.js";
import { OfflineModeSettingsGroup } from "@/settings/OfflineModeSettingsGroup.js";
import { RestrictedProfileSettingsGroup } from "@/settings/RestrictedProfileSettingsGroup.js";
import { AgeBandSettingsGroup } from "@/settings/AgeBandSettingsGroup.js";
import { SshTouchIdAgentSettingsGroup } from "@/settings/SshTouchIdAgentSettingsGroup.js";

export interface PrivacyNetworkSectionProps {
  httpProxy: string;
  httpProxyNoProxy: string;
  httpProxyCaCertPath: string;
  /** Row 2464: an optional Hugging Face mirror for model file downloads; blank turns it off. */
  huggingFaceMirror?: string;
  /** Row 1909: off by default; all four apply to the Local Host's model and sign-in traffic after a restart. */
  httpProxySocks5?: string;
  httpProxyPacUrl?: string;
  httpProxyFollowSystem?: boolean;
  httpProxyWpad?: boolean;
  modelIoFullRetentionEnabled: boolean;
  onHttpProxyChange: (proxy: string) => Promise<void>;
  onHttpProxyNoProxyChange: (noProxy: string) => Promise<void>;
  onHttpProxyCaCertPathChange: (caCertPath: string) => Promise<void>;
  onHuggingFaceMirrorChange?: (mirror: string) => Promise<void>;
  onHttpProxySocks5Change?: (socks5: string) => Promise<void>;
  onHttpProxyPacUrlChange?: (pacUrl: string) => Promise<void>;
  onHttpProxyFollowSystemChange?: (enabled: boolean) => Promise<void>;
  onHttpProxyWpadChange?: (enabled: boolean) => Promise<void>;
  onModelIoFullRetentionEnabledChange: (enabled: boolean) => Promise<void>;
}

function normalizeNoProxyList(draft: string): string {
  return draft
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .join(",");
}

export function PrivacyNetworkSection(props: PrivacyNetworkSectionProps) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  return (
    <div className="space-y-8">
      <EgressSummary />

      <OfflineModeSettingsGroup />

      {/* specs/restricted-profile.md */}
      <RestrictedProfileSettingsGroup />

      {/* specs/age-band-row1530.md */}
      <AgeBandSettingsGroup />

      <ApprovalVerificationSettingsGroup />

      <AppLockSettingsGroupV153Row1025 />

      <TrustedContactSettingsGroup />

      <PromptInjectionSettingsGroup />

      <SettingsSubsection
        title={t("settings.privacy.networkGroup")}
        description={t("settings.privacy.networkGroupDescription")}
      >
        <InlineSavedTextRow
          label={t("settings.httpProxy")}
          description={t("settings.httpProxyDescription")}
          value={props.httpProxy}
          placeholder={t("settings.httpProxyPlaceholder")}
          onSave={props.onHttpProxyChange}
        />
        {/* The no-proxy list and custom certificate apply to the same egress path as the proxy. */}
        <InlineSavedTextRow
          label={t("settings.httpProxyNoProxy")}
          description={t("settings.httpProxyNoProxyDescription")}
          value={props.httpProxyNoProxy}
          placeholder={t("settings.httpProxyNoProxyPlaceholder")}
          normalize={normalizeNoProxyList}
          onSave={props.onHttpProxyNoProxyChange}
        />
        <InlineSavedTextRow
          label={t("settings.httpProxyCaCertPath")}
          description={t("settings.httpProxyCaCertPathDescription")}
          value={props.httpProxyCaCertPath}
          placeholder={t("settings.httpProxyCaCertPathPlaceholder")}
          onSave={props.onHttpProxyCaCertPathChange}
        />
        {props.onHuggingFaceMirrorChange ? (
          <InlineSavedTextRow
            label={t("settings.huggingFaceMirror")}
            description={t("settings.huggingFaceMirrorDescription")}
            value={props.huggingFaceMirror ?? ""}
            placeholder={t("settings.huggingFaceMirrorPlaceholder")}
            validate={validateHuggingFaceMirrorSetting}
            onSave={props.onHuggingFaceMirrorChange}
          />
        ) : null}
        {/* Row 1909: other ways to find a proxy; each is off until the user sets it (specs/network-proxy.md). */}
        {props.onHttpProxySocks5Change ? (
          <InlineSavedTextRow
            label={t("settings.httpProxySocks5")}
            description={t("settings.httpProxySocks5Description")}
            value={props.httpProxySocks5 ?? ""}
            placeholder={t("settings.httpProxySocks5Placeholder")}
            validate={validateSocks5Setting}
            onSave={props.onHttpProxySocks5Change}
          />
        ) : null}
        {props.onHttpProxyPacUrlChange ? (
          <InlineSavedTextRow
            label={t("settings.httpProxyPacUrl")}
            description={t("settings.httpProxyPacUrlDescription")}
            value={props.httpProxyPacUrl ?? ""}
            placeholder={t("settings.httpProxyPacUrlPlaceholder")}
            validate={validatePacUrlSetting}
            onSave={props.onHttpProxyPacUrlChange}
          />
        ) : null}
        {props.onHttpProxyFollowSystemChange ? (
          <SettingsRow
            label={t("settings.httpProxyFollowSystem")}
            description={t("settings.httpProxyFollowSystemDescription")}
            control={
              <Switch
                aria-label={t("settings.httpProxyFollowSystem")}
                checked={props.httpProxyFollowSystem === true}
                data-testid="settings-http-proxy-follow-system"
                onCheckedChange={(checked) => {
                  void props.onHttpProxyFollowSystemChange?.(checked);
                }}
              />
            }
          />
        ) : null}
        {props.onHttpProxyWpadChange ? (
          <SettingsRow
            label={t("settings.httpProxyWpad")}
            description={t("settings.httpProxyWpadDescription")}
            control={
              <Switch
                aria-label={t("settings.httpProxyWpad")}
                checked={props.httpProxyWpad === true}
                data-testid="settings-http-proxy-wpad"
                onCheckedChange={(checked) => {
                  void props.onHttpProxyWpadChange?.(checked);
                }}
              />
            }
          />
        ) : null}
      </SettingsSubsection>

      {/* specs/link-previews.md */}
      <LinkPreviewSettingsGroup />

      {/* specs/touch-id-ssh-auth.md */}
      <SshTouchIdAgentSettingsGroup />

      <SettingsSubsection title={t("settings.privacy.recordsGroup")}>
        <SettingsRow
          label={t("settings.modelIoFullRetention")}
          description={t("settings.modelIoFullRetentionDescription")}
          control={
            <Switch
              aria-label={t("settings.modelIoFullRetention")}
              checked={props.modelIoFullRetentionEnabled}
              data-testid={TID_SETTINGS_MODEL_IO_RETENTION_SWITCH}
              onCheckedChange={(checked) => {
                void props.onModelIoFullRetentionEnabledChange(checked);
              }}
            />
          }
        />
      </SettingsSubsection>
    </div>
  );
}

type EgressDestination =
  | { kind: "none" }
  | { kind: "invalid"; baseUrl: string }
  | { kind: "host"; host: string; local: boolean; loopback: boolean };

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "::1" || lower === "[::1]" || lower === "127.0.0.1" || lower.startsWith("127.");
}

function describeDestination(baseUrl: string | null | undefined): EgressDestination {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return { kind: "none" };
  try {
    const url = new URL(trimmed);
    const loopback = isLoopbackHost(url.hostname);
    const local = loopback || isLocalNetworkHost(url.hostname);
    const host = local && url.port === "0" ? `${url.hostname} (local port)` : url.host;
    return { kind: "host", host, local, loopback };
  } catch {
    return { kind: "invalid", baseUrl: trimmed };
  }
}

/**
 * Read-only list of where model requests go. It reads the local provider settings view and never
 * changes it or contacts any endpoint.
 */
function EgressSummary() {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  // Only the provider list is read; the target is not used for any connectivity check here.
  const { modelProviders, loading, loadError } = useModelProviders({ workspacePath: "" });
  const rows = useMemo(
    () =>
      modelProviders
        .filter((provider) => provider.enabled)
        .map((provider) => ({
          id: provider.providerId,
          label: getProviderFormLabel(provider),
          destination: describeDestination(provider.config.api?.baseUrl),
        })),
    [modelProviders],
  );

  return (
    <SettingsSubsection
      title={t("settings.privacy.egressTitle")}
      description={t("settings.privacy.egressDescription")}
      level="h3"
    >
      <div data-testid={TID_SETTINGS_EGRESS_SUMMARY}>
        {loading && rows.length === 0 ? (
          <div className="py-3">
            <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
              {t("settings.privacy.egressLoading")}
            </p>
          </div>
        ) : loadError ? (
          <div className="py-3">
            <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
              {t("settings.privacy.egressUnavailable")}
            </p>
          </div>
        ) : rows.length === 0 ? (
          <div className="py-3">
            <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
              {t("settings.privacy.egressNoProviders")}
            </p>
          </div>
        ) : (
          rows.map((row) => (
            <div
              key={row.id}
              data-testid={testId(TID_SETTINGS_EGRESS_PROVIDER_ROW, row.id)}
              className="flex items-center justify-between gap-4 border-t border-border py-2.5 first:border-t-0"
            >
              <div className="min-w-0">
                <div className="truncate text-ui-base font-medium text-foreground">{row.label}</div>
                <div className="truncate font-mono text-ui-sm text-foreground-subtle">
                  {row.destination.kind === "host"
                    ? row.destination.host
                    : row.destination.kind === "invalid"
                      ? row.destination.baseUrl
                      : t("settings.privacy.egressNoEndpoint")}
                </div>
              </div>
              <span className="shrink-0 text-ui-sm text-foreground-subtle">
                {row.destination.kind === "host"
                  ? row.destination.loopback
                    ? "This Mac only"
                    : row.destination.local
                      ? t("settings.privacy.egressLocal")
                      : t("settings.privacy.egressInternet")
                  : row.destination.kind === "none"
                    ? t("settings.privacy.egressStaysLocal")
                    : t("settings.privacy.egressUnknown")}
              </span>
            </div>
          ))
        )}
        <div className="border-t border-border py-3">
          <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
            {t("settings.privacy.noTelemetry")}
          </p>
        </div>
      </div>
    </SettingsSubsection>
  );
}
