// Secret-request card controls shared by in-app RequestSecret and MCP bridge secret cards
// (Wave 1E; specs/agent-secret-requests.md). Keeps McpElicitationForm concise and enforces:
// - Show/Hide eye toggle on masked password inputs (preserving focus/caret on click)
// - Validated sign-in/setup URL button (https:// or http:// loopback via IPlatformService.openExternal)
// - Secret-provider reference mode toggle (`op://...` or `cmd://...`) with live pre-submit verify.
import { useState } from "react";
import { ExternalLinkIcon, EyeIcon, EyeOffIcon, KeyRoundIcon, TypeIcon } from "lucide-react";
import type { SecretProvider } from "@orvlet/shared/secret-providers";
import { parseSecretRequestUrl } from "@orvlet/shared/secret-request-schema";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SecretReferenceVerifyControl } from "@/settings/SecretReferenceVerifyControl.js";

/** Validated sign-in/setup button for `presentation: "secretRequest"` cards. */
export function SecretRequestSignInLink({
  url,
  disabled = false,
}: {
  url: string;
  disabled?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const parsed = parseSecretRequestUrl(url);
  if (!parsed) return null;

  const open = async () => {
    if (disabled || opening) return;
    if (!platform) {
      setOpenError(intl.formatMessage({ id: "mcpElicitation.secretSignInUnavailable" }));
      return;
    }
    setOpening(true);
    setOpenError(null);
    try {
      const result = await platform.openExternal(parsed.href);
      if (!result.opened) {
        setOpenError(intl.formatMessage({ id: "mcpElicitation.secretSignInFailed" }));
      }
    } catch {
      setOpenError(intl.formatMessage({ id: "mcpElicitation.secretSignInFailed" }));
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col items-start gap-1" data-testid="secret-request-signin">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || opening || !platform}
        onClick={() => void open()}
        data-testid="secret-request-signin-url"
      >
        <span>{intl.formatMessage({ id: "mcpElicitation.secretOpenSignIn" }, { host: parsed.host })}</span>
        <ExternalLinkIcon aria-hidden className="size-3.5" />
      </Button>
      <code
        dir="ltr"
        className="max-w-full break-all font-mono text-ui-xs text-foreground-subtle"
        data-testid="secret-request-signin-href"
      >
        {parsed.href}
      </code>
      {openError ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="secret-request-signin-error">
          {openError}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Masked secret input with an accessible Show/Hide eye toggle, plus an optional mode switch
 * on `presentation: "secretRequest"` cards to answer using a secret-provider reference (`op://` / `cmd://`).
 */
export function SecretRequestTextControl({
  id,
  fieldName,
  fieldTitle,
  placeholder,
  maxLength,
  value,
  disabled,
  invalid,
  describedBy,
  allowReferenceMode,
  referenceMode,
  referenceValue,
  secretProviders,
  onChangeValue,
  onToggleReferenceMode,
  onChangeReference,
  onBlur,
}: {
  id: string;
  fieldName: string;
  fieldTitle: string;
  placeholder?: string;
  maxLength?: number;
  value: string;
  disabled: boolean;
  invalid: boolean;
  describedBy?: string;
  allowReferenceMode: boolean;
  referenceMode: boolean;
  referenceValue: string;
  secretProviders: readonly SecretProvider[];
  onChangeValue: (next: string) => void;
  onToggleReferenceMode: (next: boolean) => void;
  onChangeReference: (next: string) => void;
  onBlur: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [revealed, setRevealed] = useState(false);

  const firstCommand = secretProviders.find(
    (provider): provider is Extract<SecretProvider, { kind: "command" }> => provider.kind === "command",
  );
  const referencePlaceholder = firstCommand
    ? `op://vault/item/field or cmd://${firstCommand.id}/key`
    : intl.formatMessage({ id: "mcpElicitation.secretReferencePlaceholder" });

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {referenceMode && allowReferenceMode ? (
        <>
          <Input
            id={id}
            type="text"
            className="font-mono text-ui-sm"
            value={referenceValue}
            disabled={disabled}
            placeholder={referencePlaceholder}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy || undefined}
            data-testid={`secret-ref-input-${fieldName}`}
            onChange={(event) => onChangeReference(event.target.value)}
            onBlur={onBlur}
          />
          {secretProviders.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" data-testid={`secret-ref-providers-${fieldName}`}>
              {secretProviders.map((provider) => {
                const prefix = provider.kind === "command" ? `cmd://${provider.id}/` : "op://";
                return (
                  <Button
                    key={provider.id}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => {
                      if (!referenceValue.startsWith(prefix)) onChangeReference(prefix);
                    }}
                    data-testid={`secret-ref-provider-${provider.id}`}
                  >
                    <KeyRoundIcon aria-hidden className="size-3" />
                    {provider.label}
                  </Button>
                );
              })}
            </div>
          ) : null}
          <SecretReferenceVerifyControl
            value={referenceValue}
            disabled={disabled}
            compact
            testIdPrefix={`secret-card-verify-${fieldName}`}
          />
        </>
      ) : (
        <div className="relative flex min-w-0 items-center">
          <Input
            id={id}
            type={revealed ? "text" : "password"}
            className="pr-9"
            value={value}
            disabled={disabled}
            placeholder={placeholder}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy || undefined}
            {...(maxLength !== undefined ? { maxLength } : {})}
            onChange={(event) => onChangeValue(event.target.value)}
            onBlur={onBlur}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label={intl.formatMessage(
              { id: revealed ? "mcpElicitation.secretHide" : "mcpElicitation.secretShow" },
              { label: fieldTitle },
            )}
            aria-pressed={revealed}
            data-testid={`secret-toggle-${fieldName}`}
            className="absolute top-1/2 right-1 -translate-y-1/2"
            // Preserve focus and caret position inside the password input.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setRevealed((current) => !current)}
          >
            {revealed ? (
              <EyeOffIcon aria-hidden className="size-3.5" />
            ) : (
              <EyeIcon aria-hidden className="size-3.5" />
            )}
          </Button>
        </div>
      )}
      {allowReferenceMode ? (
        <div className="flex items-center">
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            disabled={disabled}
            data-testid={`secret-ref-mode-${fieldName}`}
            onClick={() => {
              setRevealed(false);
              onToggleReferenceMode(!referenceMode);
            }}
          >
            {referenceMode ? (
              <>
                <TypeIcon aria-hidden className="size-3" />
                {intl.formatMessage({ id: "mcpElicitation.secretEnterValue" })}
              </>
            ) : (
              <>
                <KeyRoundIcon aria-hidden className="size-3" />
                {intl.formatMessage({ id: "mcpElicitation.secretUseReference" })}
              </>
            )}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
