// An MCP server's form in the approval area (specs/mcp-elicitation.md). The message and fields are
// the server's content: shown as plain text, marked as coming from the server, answered by hand.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ServerIcon } from "lucide-react";
import type { McpElicitationForm as McpElicitationFormData } from "@orvlet/shared/mcp-elicitation";
import { isValidSecretReference, type SecretProvider } from "@orvlet/shared/secret-providers";
import { Button } from "@/components/ui/button.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { ApprovalKeysPausedHint } from "@/ApprovalKeyGuard.js";
import {
  checkMcpElicitationForm,
  initialMcpElicitationFormValues,
  type McpElicitationFormValues,
} from "./mcpElicitationFormModel.js";
import { McpElicitationFieldInput } from "./McpElicitationFieldInput.js";
import { SecretRequestSignInLink } from "./SecretRequestCardControls.js";

export type McpElicitationAnswer =
  | { action: "accept"; content: Record<string, unknown>; secretReferences?: Record<string, string> }
  | { action: "decline" }
  | { action: "cancel" };

interface McpElicitationFormProps {
  interactionId: string;
  form: McpElicitationFormData | undefined;
  onRespond: (answer: McpElicitationAnswer) => void;
  responding?: boolean;
  /** Optional configured secret providers override (defaults to Settings snapshot). */
  secretProviders?: readonly SecretProvider[];
}

/** Seconds until the tool call that asked ends, updated every second; null without a deadline. */
function useSecondsLeft(expiresAt: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return expiresAt === undefined ? null : Math.max(0, Math.ceil((expiresAt - now) / 1_000));
}

export function McpElicitationForm({
  interactionId,
  form,
  onRespond,
  responding = false,
  secretProviders: secretProvidersProp,
}: McpElicitationFormProps) {
  const { intl } = useOrvletIntl();
  const settingsSnapshot = useOptionalSettingsSnapshot();
  const secretProviders = secretProvidersProp ?? settingsSnapshot?.secretProviders ?? [];
  const isSecretRequest = form?.presentation === "secretRequest";
  const [dismissed, setDismissed] = useState(false);
  const awaitingReissue = form?.source === "agent" && form?.recovery === "awaiting-reissue";
  const dismiss = () => form?.source === "agent" ? setDismissed(true) : onRespond({ action: "cancel" });
  const secondsLeft = useSecondsLeft(form?.expiresAt);
  const expired = secondsLeft === 0;
  const fields = form?.fields ?? [];
  const [values, setValues] = useState<McpElicitationFormValues>(() => initialMcpElicitationFormValues(fields));
  const [referenceMode, setReferenceMode] = useState<Record<string, boolean>>({});
  const [referenceValues, setReferenceValues] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const refInvalidMessage = intl.formatMessage({ id: "mcpElicitation.secretReferenceInvalid" });
  const check = useMemo(() => {
    const activeRefNames = new Set(
      isSecretRequest
        ? fields
            .filter((field) => field.kind === "text" && field.sensitive === true && referenceMode[field.name] === true)
            .map((field) => field.name)
        : [],
    );
    const valueFields = fields.filter((field) => !activeRefNames.has(field.name));
    const valueCheck = checkMcpElicitationForm(valueFields, values);
    const errors: Record<string, string> = valueCheck.valid ? {} : { ...valueCheck.errors };
    const secretReferences: Record<string, string> = {};
    for (const name of activeRefNames) {
      const trimmed = (referenceValues[name] ?? "").trim();
      if (!isValidSecretReference(trimmed)) {
        errors[name] = refInvalidMessage;
      } else {
        secretReferences[name] = trimmed;
      }
    }
    const valid = Object.keys(errors).length === 0;
    return {
      valid,
      content: valueCheck.valid ? valueCheck.content : {},
      secretReferences,
      errors,
    };
  }, [fields, isSecretRequest, refInvalidMessage, referenceMode, referenceValues, values]);
  // Enter (submit) waits for the arming delay (specs/tool-approvals.md, "Keyboard arming after
  // focus changes"); clicks are immediate.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { armed: keysArmed, keysState } = useApprovalKeyboardArming(rootRef, interactionId);

  const setValue = (name: string, value: string | boolean | string[]) => {
    setValues((current) => ({ ...current, [name]: value }));
  };
  const submit = () => {
    setSubmitAttempted(true);
    if (awaitingReissue || responding || !form || !check.valid || expired) return;
    const hasRefs = Object.keys(check.secretReferences).length > 0;
    const payload: McpElicitationAnswer = {
      action: "accept",
      content: check.content,
      ...(hasRefs ? { secretReferences: check.secretReferences } : {}),
    };
    if (isSecretRequest) {
      // Clear secret inputs immediately so password managers do not prompt to save a login.
      setValues(initialMcpElicitationFormValues(fields));
      setReferenceValues({});
    }
    onRespond(payload);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !responding) {
      event.preventDefault();
      dismiss();
    }
  };

  if (dismissed) return (
    <Button variant="outline" size="sm" data-testid="acp-elicitation-reopen" onClick={() => setDismissed(false)}>
      {intl.formatMessage({ id: "mcpElicitation.reopen" })}
    </Button>
  );

  return (
    <div
      ref={rootRef}
      className={cn("w-full shrink-0 transition-opacity duration-150", !keysArmed && "opacity-80")}
      data-testid="mcp-elicitation-form"
      data-approval-keys={keysState}
      onKeyDown={onKeyDown}
    >
      <div className="flex w-full max-h-[min(72dvh,42rem)] flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-xs">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-start gap-2">
            <ServerIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
            <div className="min-w-0 flex-1">
            {awaitingReissue && <p role="status" className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "mcpElicitation.awaitingReissue" })}</p>}
              <p className="text-ui-base font-medium leading-5 text-foreground" data-testid="mcp-elicitation-title">
                {intl.formatMessage(
                  { id: form?.presentation === "secretRequest" ? "mcpElicitation.secretTitle" : form?.source === "agent" ? "mcpElicitation.agentTitle" : "mcpElicitation.title" },
                  { server: form?.serverName ?? "" },
                )}
              </p>
              <p className="mt-1 text-ui-sm text-foreground-subtle" data-testid="mcp-elicitation-untrusted">
                {intl.formatMessage({
                  id:
                    form?.presentation === "secretRequest"
                      ? form.delivery === "file"
                        ? fields.length > 1
                          ? "mcpElicitation.secretFilesNote"
                          : "mcpElicitation.secretFileNote"
                        : "mcpElicitation.secretNote"
                      : form?.source === "agent"
                        ? "mcpElicitation.agentUntrusted"
                        : "mcpElicitation.untrusted",
                })}
              </p>
            </div>
          </div>
          {secondsLeft !== null ? (
            <p
              className={expired ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground-subtle"}
              data-testid="mcp-elicitation-time-left"
              aria-live="polite"
            >
              {expired
                ? intl.formatMessage({ id: "mcpElicitation.expired" })
                : intl.formatMessage({ id: "mcpElicitation.timeLeft" }, { seconds: String(secondsLeft) })}
            </p>
          ) : null}
          {form ? (
            <>
              {form.message ? (
                <p
                  className="whitespace-pre-wrap break-words rounded-lg bg-muted px-2 py-1.5 text-ui-base text-foreground"
                  data-testid="mcp-elicitation-message"
                >
                  {form.message}
                </p>
              ) : null}
              {isSecretRequest && form.signInUrl ? (
                <SecretRequestSignInLink url={form.signInUrl} disabled={responding || awaitingReissue} />
              ) : null}
              {fields.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "mcpElicitation.noFields" })}</p>
              ) : (
                <form
                  className="flex flex-col gap-3"
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    submit();
                  }}
                >
                  {fields.map((field) => (
                    <McpElicitationFieldInput
                      key={field.name}
                      id={`mcp-elicitation-${interactionId}-${field.name}`}
                      field={field}
                      value={values[field.name]}
                      isSecretRequest={isSecretRequest}
                      referenceMode={referenceMode[field.name] === true}
                      referenceValue={referenceValues[field.name] ?? ""}
                      secretProviders={secretProviders}
                      error={touched[field.name] || submitAttempted ? check.errors[field.name] : undefined}
                      disabled={responding || awaitingReissue}
                      requiredLabel={intl.formatMessage({ id: "mcpElicitation.required" })}
                      secretWarning={intl.formatMessage({ id: "mcpElicitation.secretWarning" })}
                      noChoiceLabel={intl.formatMessage({ id: "mcpElicitation.noChoice" })}
                      onChange={(value) => setValue(field.name, value)}
                      onToggleReferenceMode={(next) => {
                        setReferenceMode((current) => ({ ...current, [field.name]: next }));
                        setTouched((current) => ({ ...current, [field.name]: false }));
                      }}
                      onChangeReference={(next) =>
                        setReferenceValues((current) => ({ ...current, [field.name]: next }))
                      }
                      onBlur={() => setTouched((current) => ({ ...current, [field.name]: true }))}
                    />
                  ))}
                  {/* Enter in a text field submits. */}
                  <button type="submit" hidden aria-hidden tabIndex={-1} />
                </form>
              )}
            </>
          ) : (
            <p role="alert" className="text-ui-sm text-destructive">
              {intl.formatMessage({ id: "mcpElicitation.invalidForm" })}
            </p>
          )}
        </div>
        <ApprovalKeysPausedHint paused={!keysArmed} className="px-3" />
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-2">
          <Button
            variant="ghost"
            disabled={responding}
            onClick={dismiss}
            data-testid="mcp-elicitation-cancel"
          >
            {intl.formatMessage({ id: form?.source === "agent" ? "mcpElicitation.dismiss" : "mcpElicitation.cancel" })}
          </Button>
          <Button
            variant="outline"
            disabled={responding || awaitingReissue}
            onClick={() => onRespond({ action: "decline" })}
            data-testid="mcp-elicitation-decline"
          >
            {intl.formatMessage({ id: "mcpElicitation.decline" })}
          </Button>
          <Button
            disabled={awaitingReissue || responding || !form || !check.valid || expired}
            onClick={submit}
            data-testid="mcp-elicitation-submit"
          >
            {intl.formatMessage({ id: "mcpElicitation.submit" })}
          </Button>
        </div>
      </div>
    </div>
  );
}
