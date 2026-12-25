/** Explicit sign-in and account status for this user's Ollama daemon; see the focused Ollama Cloud spec. */
import { useCallback, useState } from "react";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import type { IProviderSettingsService } from "@orvlet/services";

type AccountStatus = Awaited<ReturnType<IProviderSettingsService["getOllamaCloudAccountStatus"]>>;
type PanelState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly action: "check" | "signin" | "signout" }
  | { readonly kind: "ready"; readonly status: AccountStatus; readonly browserOpened: boolean }
  | { readonly kind: "error"; readonly message: string };

export function isOllamaCloudAccountPanelTarget(
  provider: unknown,
): boolean {
  if (!isRecord(provider) || provider.templateId !== "ollama" || !isRecord(provider.config)) return false;
  const api = provider.config.api;
  return isRecord(api) && typeof api.baseUrl === "string" && isLocalNetworkProviderBaseUrl(api.baseUrl);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Revalidate the Host-returned URL at the external browser boundary. */
export function isTrustedOllamaCloudSignInUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4_096) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.origin === "https://ollama.com" &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function OllamaCloudAccountSection({
  provider,
}: {
  provider: ProviderSettingsFormProvider;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const [state, setState] = useState<PanelState>({ kind: "idle" });

  const run = useCallback(
    async (action: "check" | "signin" | "signout") => {
      setState({ kind: "loading", action });
      try {
        if (action === "check") {
          const status = await providerSettingsService.getOllamaCloudAccountStatus(provider.providerId);
          setState({ kind: "ready", status, browserOpened: false });
          return;
        }
        if (action === "signin") {
          const signInUrl = await providerSettingsService.getOllamaCloudSignInUrl(provider.providerId);
          if (!isTrustedOllamaCloudSignInUrl(signInUrl)) {
            throw new Error("Ollama returned a sign-in link outside the official Ollama website.");
          }
          platform.openExternal(signInUrl);
          setState({ kind: "ready", status: { state: "signed-out" }, browserOpened: true });
          return;
        }
        await providerSettingsService.signOutOllamaCloudAccount(provider.providerId);
        setState({ kind: "ready", status: { state: "signed-out" }, browserOpened: false });
      } catch (cause) {
        setState({
          kind: "error",
          message: cause instanceof Error ? cause.message : "The Ollama account action failed.",
        });
      }
    },
    [platform, provider.providerId, providerSettingsService],
  );

  if (!isOllamaCloudAccountPanelTarget(provider)) return null;

  const busy = state.kind === "loading";
  return (
    <section
      aria-label="Ollama Cloud account"
      className="rounded-md border border-border bg-card px-3 py-2.5"
      data-testid="ollama-cloud-account"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-ui-base font-medium text-foreground">Ollama Cloud account</h3>
          {state.kind === "idle" ? (
            <p className="mt-0.5 text-ui-sm text-foreground-subtle">
              Check the account signed in to this Ollama server. Local models do not need sign-in.
            </p>
          ) : null}
          {state.kind === "loading" ? (
            <p aria-live="polite" className="mt-0.5 text-ui-sm text-foreground-subtle">
              {state.action === "check"
                ? "Checking Ollama account…"
                : state.action === "signin"
                  ? "Preparing Ollama sign-in…"
                  : "Signing out of Ollama…"}
            </p>
          ) : null}
          {state.kind === "ready" && state.status.state === "signed-in" ? (
            <p aria-live="polite" className="mt-0.5 text-ui-sm text-foreground-subtle">
              Signed in as <span className="text-foreground">{state.status.name}</span>
              {state.status.plan ? ` · ${state.status.plan} plan` : ""}
            </p>
          ) : null}
          {state.kind === "ready" && state.status.state === "signed-out" ? (
            <p aria-live="polite" className="mt-0.5 text-ui-sm text-foreground-subtle">
              {state.browserOpened
                ? "Ollama sign-in opened in your browser. Return here and check the account status when finished."
                : "This Ollama server is signed out. Sign in to use its cloud models."}
            </p>
          ) : null}
          {state.kind === "error" ? (
            <p aria-live="polite" className="mt-0.5 text-ui-sm text-destructive">
              {state.message}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="ollama-cloud-account-check"
            disabled={busy}
            onClick={() => void run("check")}
          >
            Check status
          </Button>
          {state.kind === "ready" && state.status.state === "signed-in" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="ollama-cloud-account-signout"
              disabled={busy}
              onClick={() => void run("signout")}
            >
              Sign out
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              data-testid="ollama-cloud-account-signin"
              disabled={busy || (state.kind === "ready" && state.status.state === "signed-in")}
              onClick={() => void run("signin")}
            >
              Sign in
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
