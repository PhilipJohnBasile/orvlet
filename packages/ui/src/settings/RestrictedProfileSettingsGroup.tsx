// Settings → Privacy & network → Restricted profile (specs/restricted-profile.md). The Host edits this
// Mac's profile file; every agent, the Host and Main enforce it from that file. Nothing here decides
// anything: the labels show what the lower layers do.
import { useState } from "react";
import {
  RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS,
  RESTRICTED_PROFILE_EXCEPTION_KINDS,
  isRestrictedProfileExceptionExpired,
  restrictedProfileExceptionRisk,
  type RestrictedProfileExceptionKind,
} from "@orvlet/shared/restricted-profile";
import type { RestrictedProfileChangeRequest } from "@orvlet/shared/restricted-profile-change";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useRestrictedProfile } from "@/hooks/useRestrictedProfile.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

const KIND_LABELS: Record<RestrictedProfileExceptionKind, string> = {
  web: "Web host (WebFetch, Browser Use)",
  connector: "Connector (MCP server name)",
  embed: "Embed host (remote images, link previews)",
};
const DAY_CHOICES = [1, RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS, 30, 90] as const;

export function RestrictedProfileSettingsGroup() {
  const { view, unavailable, error, change } = useRestrictedProfile();
  const [kind, setKind] = useState<RestrictedProfileExceptionKind>("web");
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [days, setDays] = useState<number>(RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS);
  const [busy, setBusy] = useState(false);

  if (unavailable) return null;
  const state = view?.state;
  const active = state?.active === true;
  const now = Date.now();

  const run = async (request: RestrictedProfileChangeRequest, done?: () => void) => {
    setBusy(true);
    try {
      await change(request);
      done?.();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[restricted-profile] change failed", { action: request.action, error: message });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const switchDescription = state?.error
    ? `${state.error} The profile stays on with no exceptions until the file is fixed or removed.`
    : state?.requiredByAdministrator
      ? "Required by your administrator on this computer."
      : active
        ? "On. The routes below are refused by the agent, the Host and the app window, not only hidden here."
        : "Turns off the agent's routes out of this Mac except the exceptions you keep below.";

  return (
    <SettingsSubsection
      title="Restricted profile"
      description="A high-protection profile for sensitive work: web tools, browsing, connectors, embeds, cross-task tools and command network are off except for narrow exceptions that expire."
    >
      <SwitchRow
        label="Restricted profile"
        description={switchDescription}
        checked={active}
        disabled={busy || !view || state?.requiredByAdministrator === true || Boolean(state?.error)}
        testId="settings-restricted-profile-switch"
        onChange={(checked) => void run({ action: checked ? "enable" : "disable" })}
      />
      {error ? <p className="px-4 py-2 text-ui-sm text-foreground-subtle">{error}</p> : null}
      {view ? (
        <div className="space-y-3 px-4 py-3" data-testid="settings-restricted-profile-routes">
          <div className="text-ui-base font-medium text-foreground">{active ? "What is refused now" : "What it refuses when on"}</div>
          <ul className="space-y-1.5">
            {view.routes.map((route) => (
              <li key={route.id} className="text-ui-sm" data-testid="settings-restricted-profile-route">
                <span className="font-medium text-foreground">{route.label}: </span>
                <span className="text-foreground-subtle">{route.effect}</span>
              </li>
            ))}
          </ul>
          <div className="text-ui-base font-medium text-foreground">Not covered</div>
          <ul className="space-y-1.5">
            {view.notCovered.map((line) => (
              <li key={line} className="text-ui-sm text-foreground-subtle" data-testid="settings-restricted-profile-not-covered">
                {line}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {view ? (
        <div className="space-y-3 border-t border-border px-4 py-3" data-testid="settings-restricted-profile-exceptions">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">Exceptions</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !view.state.exceptions.some((exception) => isRestrictedProfileExceptionExpired(exception, now))}
              data-testid="settings-restricted-profile-prune"
              onClick={() => void run({ action: "remove-expired" })}
            >
              Remove expired
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || view.historyLength === 0}
              data-testid="settings-restricted-profile-undo"
              onClick={() => void run({ action: "rollback" })}
            >
              Undo last change
            </Button>
          </div>
          {state && !state.userExceptionsAllowed ? (
            <p className="text-ui-sm text-foreground-subtle">Your administrator does not allow exceptions on this computer; none applies.</p>
          ) : null}
          {view.state.exceptions.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No exceptions. Everything listed above is refused.</p>
          ) : (
            <ul className="space-y-2">
              {view.state.exceptions.map((exception) => {
                const expired = isRestrictedProfileExceptionExpired(exception, now);
                return (
                  <li
                    key={exception.id}
                    className="space-y-1 rounded-md border border-border px-3 py-2"
                    data-testid="settings-restricted-profile-exception"
                    data-exception-id={exception.id}
                    data-expired={expired ? "true" : "false"}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-ui-sm text-foreground">{exception.target}</span>
                      <Badge variant="outline">{KIND_LABELS[exception.kind]}</Badge>
                      {expired ? (
                        <Badge variant="secondary">Expired, not applied</Badge>
                      ) : (
                        <Badge variant="destructive">Elevated risk</Badge>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        data-testid="settings-restricted-profile-remove"
                        onClick={() => void run({ action: "remove-exception", id: exception.id })}
                      >
                        Remove
                      </Button>
                    </div>
                    <p className="text-ui-sm text-foreground-subtle">{restrictedProfileExceptionRisk(exception)}</p>
                    <p className="text-ui-sm text-foreground-subtle">
                      {`Reason: ${exception.reason} · Added ${new Date(exception.createdAt).toLocaleString()} · ${expired ? "Expired" : "Expires"} ${new Date(exception.expiresAt).toLocaleString()}`}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className="flex flex-wrap items-end gap-2"
            data-testid="settings-restricted-profile-add"
            onSubmit={(event) => {
              event.preventDefault();
              void run({ action: "add-exception", kind, target: target.trim(), reason: reason.trim(), days }, () => {
                setTarget("");
                setReason("");
              });
            }}
          >
            <Select
              value={kind}
              disabled={busy}
              onValueChange={(value) => setKind(value as RestrictedProfileExceptionKind)}
            >
              <SelectTrigger aria-label="Exception kind" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RESTRICTED_PROFILE_EXCEPTION_KINDS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {KIND_LABELS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label="Exception target"
              className="w-48"
              placeholder={kind === "connector" ? "github" : "docs.example.com"}
              value={target}
              disabled={busy}
              onChange={(event) => setTarget(event.currentTarget.value)}
            />
            <Input
              aria-label="Exception reason"
              className="w-64"
              placeholder="Why this is needed"
              value={reason}
              disabled={busy}
              onChange={(event) => setReason(event.currentTarget.value)}
            />
            <Select
              value={String(days)}
              disabled={busy}
              onValueChange={(value) => setDays(Number(value))}
            >
              <SelectTrigger aria-label="Exception duration" className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DAY_CHOICES.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {value === 1 ? "1 day" : `${value} days`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="submit" variant="outline" size="sm" disabled={busy || !target.trim() || !reason.trim()}>
              Add exception
            </Button>
          </form>
          <p className="text-ui-sm text-foreground-subtle">
            {`Saved in ${view.state.filePath}. Every exception expires; review them before renewing.`}
          </p>
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
