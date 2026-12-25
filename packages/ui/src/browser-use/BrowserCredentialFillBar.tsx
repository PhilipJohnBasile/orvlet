// The masked credential prompt and the Resume browser access control for one browser tab
// (specs/browser-credential-fill-v153-row1376.md). The value lives only in the uncontrolled
// password input until Fill once sends it straight to Main; it is never kept in React state.
import { useEffect, useRef, useState } from "react";
import { KeyRoundIcon, LockIcon } from "lucide-react";
import type {
  BrowserCredentialFillPromptPayload,
  BrowserCredentialGuardPayload,
  BrowserSavedAccounts,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

export function BrowserCredentialFillBar({ tabId }: { tabId: string }) {
  const platform = useOptionalPlatform();
  const [prompt, setPrompt] = useState<BrowserCredentialFillPromptPayload | null>(null);
  const [guard, setGuard] = useState<BrowserCredentialGuardPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  // Saved accounts for the prompt's origin (names only) and the user's explicit per-site grant.
  const [saved, setSaved] = useState<{ requestId: string; accounts: BrowserSavedAccounts } | null>(null);
  const [allowSite, setAllowSite] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const clearInput = () => {
    if (inputRef.current) inputRef.current.value = "";
  };

  useEffect(() => {
    if (!platform?.onBrowserCredentialFillPrompt) return;
    return platform.onBrowserCredentialFillPrompt((payload) => {
      if (payload.closed) {
        setPrompt((current) => {
          if (current?.requestId !== payload.requestId) return current;
          clearInput();
          return null;
        });
        return;
      }
      if (payload.tabId !== tabId) return;
      clearInput();
      setFeedback(null);
      setPrompt(payload);
    });
  }, [platform, tabId]);

  useEffect(() => {
    if (!platform?.onBrowserCredentialGuard) return;
    return platform.onBrowserCredentialGuard((payload) => {
      if (payload.tabId !== tabId) return;
      setGuard(payload.paused ? payload : null);
      if (!payload.paused) setFeedback(null);
    });
  }, [platform, tabId]);

  // The request ends by itself when it expires; drop the prompt and its input then.
  useEffect(() => {
    if (!prompt) return;
    const timer = setTimeout(() => {
      clearInput();
      setPrompt((current) => (current?.requestId === prompt.requestId ? null : current));
    }, Math.max(0, prompt.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [prompt]);

  useEffect(() => {
    if (prompt) inputRef.current?.focus();
  }, [prompt]);

  useEffect(() => {
    setSaved(null);
    setAllowSite(false);
    if (!prompt || !platform?.getBrowserCredentialSavedAccounts) return;
    let current = true;
    const requestId = prompt.requestId;
    void platform
      .getBrowserCredentialSavedAccounts(requestId)
      .then((accounts) => {
        if (current && accounts.available) setSaved({ requestId, accounts });
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [platform, prompt]);

  if (!prompt && !guard) return null;

  const fillOnce = async () => {
    if (!prompt || busy || !platform?.submitBrowserCredentialFill) return;
    const value = inputRef.current?.value ?? "";
    if (!value) return;
    clearInput();
    setBusy(true);
    try {
      const result = await platform.submitBrowserCredentialFill({ requestId: prompt.requestId, value });
      setFeedback(result.filled ? null : "The password was not filled. The page may have changed; the agent can ask again.");
    } catch {
      setFeedback("The password was not filled.");
    } finally {
      setPrompt(null);
      setBusy(false);
    }
  };

  const useSaved = async (account: string, allowed: boolean) => {
    if (!prompt || busy || !platform?.fillBrowserCredentialFromSaved) return;
    if (!allowed && !allowSite) {
      setFeedback(`Allow Orvlet to use the saved password for ${account} on ${prompt.origin} first.`);
      return;
    }
    clearInput();
    setBusy(true);
    try {
      const result = await platform.fillBrowserCredentialFromSaved({
        requestId: prompt.requestId,
        account,
        allowSite: allowed || allowSite,
      });
      if (result.needsGrant) {
        setFeedback(`Allow Orvlet to use the saved password for ${account} on ${prompt.origin} first.`);
        return;
      }
      setFeedback(
        result.filled
          ? null
          : result.reason === "denied"
            ? "macOS did not allow Orvlet to read that saved password."
            : result.reason === "not_found"
              ? "That saved password is no longer there."
              : "The password was not filled. The page may have changed; the agent can ask again.",
      );
      setPrompt(null);
    } catch {
      setFeedback("The password was not filled.");
      setPrompt(null);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!prompt) return;
    clearInput();
    const requestId = prompt.requestId;
    setPrompt(null);
    await platform?.submitBrowserCredentialFill?.({ requestId, cancel: true }).catch(() => undefined);
  };

  const resume = async () => {
    if (!guard || busy || !platform?.resumeBrowserCredentialAccess) return;
    setBusy(true);
    try {
      const result = await platform.resumeBrowserCredentialAccess({
        requestId: guard.requestId,
        tabId,
        displayedOrigin: guard.origin,
      });
      if (!result.resumed) {
        setFeedback("Browser access stays paused: this tab is no longer on " + guard.origin + ".");
      }
    } catch {
      setFeedback("Browser access stays paused.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shrink-0 border-b border-border bg-background-alt px-3 py-2 text-ui-sm" data-testid="browser-credential-fill-bar">
      {prompt ? (
        <form
          className="flex flex-col gap-2"
          data-testid="browser-credential-fill-prompt"
          onSubmit={(event) => {
            event.preventDefault();
            void fillOnce();
          }}
        >
          <div className="flex items-center gap-2 text-foreground">
            <KeyRoundIcon aria-hidden className="size-4 shrink-0" />
            <span>
              The agent asks you to fill the <strong data-testid="browser-credential-fill-field">{prompt.fieldLabel}</strong> field on{" "}
              <strong className="break-all" data-testid="browser-credential-fill-origin">{prompt.origin}</strong>.
            </span>
          </div>
          {saved && saved.requestId === prompt.requestId && saved.accounts.accounts.length > 0 ? (
            <div className="flex flex-col gap-1.5" data-testid="browser-credential-saved">
              <p className="text-foreground-subtle">
                Saved in {saved.accounts.source?.label ?? "your saved passwords"}. Orvlet reads the password itself and fills it; the
                agent never sees it.
              </p>
              {saved.accounts.accounts.some((entry) => !entry.allowed) ? (
                <label className="flex items-center gap-2 text-foreground">
                  <input
                    type="checkbox"
                    checked={allowSite}
                    disabled={busy}
                    onChange={(event) => setAllowSite(event.target.checked)}
                    data-testid="browser-credential-saved-allow"
                  />
                  <span>
                    Allow Orvlet to use this saved password on <strong className="break-all">{prompt.origin}</strong> (you can revoke it
                    in Settings → Browser)
                  </span>
                </label>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {saved.accounts.accounts.map((entry) => (
                  <Button
                    key={entry.account}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || (!entry.allowed && !allowSite)}
                    data-testid="browser-credential-saved-use"
                    data-account={entry.account}
                    data-allowed={entry.allowed ? "true" : "false"}
                    onClick={() => void useSaved(entry.account, entry.allowed)}
                  >
                    Use saved password for {entry.account}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
          <p className="text-foreground-subtle">
            Paste the saved password, for example from the Passwords app. It goes to this site only; the agent never sees it, and
            Orvlet does not keep it.
          </p>
          <div className="flex items-center gap-2">
            <Input
              ref={inputRef}
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={`Password for ${prompt.origin}`}
              className="flex-1"
              data-testid="browser-credential-fill-input"
            />
            <Button type="submit" size="sm" disabled={busy} data-testid="browser-credential-fill-submit">
              Fill once
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void cancel()} data-testid="browser-credential-fill-cancel">
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {guard ? (
        <div className="flex items-center gap-2" data-testid="browser-access-paused">
          <LockIcon aria-hidden className="size-4 shrink-0" />
          <span className="flex-1">
            Browser access is paused after the sign-in on <strong className="break-all">{guard.origin}</strong>. The agent can click
            and press keys but cannot read this page. Finish any extra verification yourself, then resume.
          </span>
          <Button type="button" size="sm" disabled={busy} onClick={() => void resume()} data-testid="browser-access-resume">
            Resume browser access
          </Button>
        </div>
      ) : null}
      {feedback ? (
        <p role="status" className="mt-1 text-foreground-subtle" data-testid="browser-credential-fill-feedback">
          {feedback}
        </p>
      ) : null}
    </div>
  );
}
