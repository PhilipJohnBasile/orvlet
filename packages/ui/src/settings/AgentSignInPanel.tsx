// The agent card's Sign in (row 3097, specs/external-agents.md "Sign-in"): the agent's own sign-in methods, a link or device code the
// agent prints while it waits, a terminal command to run, and Cancel, Retry and Sign out. Success is shown only after the agent
// confirms. Orvlet stores no credential and never invents an account.
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSignInState } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { requestAgentLaunchTerminal } from "@/agent-launchers/agentLaunchRequests.js";

export interface AgentSignInApi {
  start: () => Promise<AgentSignInState>;
  authenticate: (sessionId: string, methodId: string) => Promise<AgentSignInState>;
  state: (sessionId: string) => Promise<AgentSignInState>;
  cancel: (sessionId: string) => Promise<AgentSignInState>;
  signOut: (sessionId: string) => Promise<AgentSignInState>;
  /** A terminal method's command, prepared for an Orvlet terminal tab (row 3097). */
  prepareTerminal: (sessionId: string, methodId: string, cwd: string) => Promise<{ launchId: string; title: string; cwd: string; commandLine: string }>;
  close: (sessionId: string) => Promise<void>;
}

const POLL_MS = 1000;

export function AgentSignInPanel({ agentId, api, cwd, onLeaveSettings }: { agentId: string; api: AgentSignInApi; cwd?: string; onLeaveSettings?: () => void }) {
  const [state, setState] = useState<AgentSignInState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef<string | null>(null);
  // The parent builds a fresh API object on every render (one per agent card); closing the sign-in on
  // that identity change would kill the session the panel is still showing. Only a real unmount closes.
  const apiRef = useRef(api);
  apiRef.current = api;

  const run = useCallback(async (action: () => Promise<AgentSignInState>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      sessionRef.current = next.phase === "cancelled" ? null : next.sessionId;
      setState(next);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "") : "Sign-in did not work.");
    } finally {
      setBusy(false);
    }
  }, []);

  // While the agent waits, look at its state once a second: the link or code it prints, then its answer.
  useEffect(() => {
    if (state?.phase !== "waiting") return undefined;
    const timer = setInterval(() => {
      const id = sessionRef.current;
      if (id) void api.state(id).then(setState, () => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [api, state?.phase]);

  // Leaving the card stops the agent that was only started for the sign-in. The cleanup deliberately
  // has no dependencies: a new `api` object from a re-render must not close the open session.
  useEffect(() => () => { const id = sessionRef.current; if (id) void apiRef.current.close(id).catch(() => undefined); }, []);

  if (!state) {
    return (
      <div className="pb-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} data-testid={`settings-coding-agent-signin-${agentId}`} onClick={() => void run(api.start)}>
          Sign in
        </Button>
        {error ? <p className="pt-1 text-ui-sm text-destructive" role="alert" data-testid={`settings-coding-agent-signin-error-${agentId}`}>{error}</p> : null}
      </div>
    );
  }
  const waiting = state.phase === "waiting";
  return (
    <div className="flex flex-col gap-2 pb-3" data-testid={`settings-coding-agent-signin-panel-${agentId}`} data-phase={state.phase}>
      <p className="text-ui-sm text-foreground-subtle">Sign-in is handled by {state.agentTitle} itself. Orvlet keeps no credential.</p>
      {state.methods.length === 0 ? <p className="text-ui-sm">This agent offers no sign-in method.</p> : null}
      <ul className="flex flex-col gap-1" data-testid={`settings-coding-agent-signin-methods-${agentId}`}>
        {state.methods.map((method) => (
          <li key={method.id} className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" size="sm" disabled={busy || waiting || method.kind === "terminal"} hidden={method.kind === "terminal"} data-testid={`settings-coding-agent-signin-method-${agentId}-${method.id}`} onClick={() => void run(() => api.authenticate(state.sessionId, method.id))}>
              {method.name}
            </Button>
            {method.description ? <span className="text-ui-sm text-foreground-subtle">{method.description}</span> : null}
            {method.kind === "terminal" ? (
              <span className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid={`settings-coding-agent-signin-command-${agentId}-${method.id}`}>
                <code className="font-mono">{method.commandLine}</code>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy || waiting || !cwd}
                  data-testid={`settings-coding-agent-signin-terminal-${agentId}-${method.id}`}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    void api.prepareTerminal(state.sessionId, method.id, cwd!).then(
                      (prepared) => {
                        if (!requestAgentLaunchTerminal({ launchId: prepared.launchId, title: prepared.title, cwd: prepared.cwd })) setError("Open a project window to run the sign-in in a terminal.");
                        else onLeaveSettings?.();
                      },
                      (caught: unknown) => setError(caught instanceof Error ? caught.message : "Could not prepare the terminal."),
                    ).finally(() => setBusy(false));
                  }}
                >
                  Run in an Orvlet terminal
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy || waiting} data-testid={`settings-coding-agent-signin-confirm-${agentId}-${method.id}`} onClick={() => void run(() => api.authenticate(state.sessionId, method.id))}>
                  I finished: ask {state.agentTitle} to confirm
                </Button>
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {waiting ? <p className="text-ui-sm" role="status" data-testid={`settings-coding-agent-signin-status-${agentId}`}>Waiting for {state.agentTitle} to confirm. Open the link or enter the code it shows, if any.</p> : null}
      {state.urls.map((url) => <p key={url} className="text-ui-sm" data-testid={`settings-coding-agent-signin-url-${agentId}`}>Open this link in your browser: <span className="font-mono break-all">{url}</span></p>)}
      {state.codes.map((code) => <p key={code} className="text-ui-sm" data-testid={`settings-coding-agent-signin-code-${agentId}`}>Enter this code: <span className="font-mono">{code}</span></p>)}
      {state.phase === "signedIn" ? <p className="text-ui-sm text-success" role="status" data-testid={`settings-coding-agent-signin-done-${agentId}`}>{state.message}</p> : null}
      {state.phase === "failed" || state.phase === "cancelled" ? <p className="text-ui-sm text-destructive" role="alert" data-testid={`settings-coding-agent-signin-failure-${agentId}`}>{state.message}</p> : null}
      {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
      <div className="flex gap-2">
        {waiting ? <Button type="button" variant="outline" size="sm" data-testid={`settings-coding-agent-signin-cancel-${agentId}`} onClick={() => void run(() => api.cancel(state.sessionId))}>Cancel</Button> : null}
        {state.phase === "failed" && state.methodId ? <Button type="button" variant="outline" size="sm" disabled={busy} data-testid={`settings-coding-agent-signin-retry-${agentId}`} onClick={() => void run(() => api.authenticate(state.sessionId, state.methodId!))}>Retry</Button> : null}
        {state.canSignOut && !waiting ? <Button type="button" variant="outline" size="sm" disabled={busy} data-testid={`settings-coding-agent-signin-signout-${agentId}`} onClick={() => void run(() => api.signOut(state.sessionId))}>Sign out</Button> : null}
        {!waiting ? <Button type="button" variant="ghost" size="sm" data-testid={`settings-coding-agent-signin-close-${agentId}`} onClick={() => { const id = state.sessionId; sessionRef.current = null; setState(null); void api.close(id).catch(() => undefined); }}>Close</Button> : null}
      </div>
    </div>
  );
}
