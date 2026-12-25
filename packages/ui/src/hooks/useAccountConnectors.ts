// Settings → Connectors → Accounts (specs/account-connectors.md): the Local Host's account
// connectors through IAccountConnectorsService. Reading the state contacts no service; a sign-in
// is polled while it is pending so the row updates when the browser comes back.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AccountConnectorsCommand,
  AccountConnectorsCommandResult,
  AccountConnectorsState,
  AccountSignInPreview,
  AccountSignInStatus,
} from "@orvlet/shared/account-connectors";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface AccountConnectorsHook {
  /** Null until the first read, or on hosts without the service. */
  state: AccountConnectorsState | null;
  available: boolean;
  refresh: () => Promise<void>;
  run: (command: AccountConnectorsCommand) => Promise<AccountConnectorsCommandResult>;
  previewSignIn: (accountId: string) => Promise<AccountSignInPreview>;
  startSignIn: (accountId: string) => Promise<AccountSignInStatus>;
  signInStatus: (accountId: string) => Promise<AccountSignInStatus>;
  cancelSignIn: (accountId: string) => Promise<void>;
}

export function useAccountConnectors(options: { pollPendingMs?: number } = {}): AccountConnectorsHook {
  const services = useOptionalServices();
  const service = services?.accountConnectorsService;
  const [state, setState] = useState<AccountConnectorsState | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getState();
      if (alive.current) setState(next);
    } catch (error) {
      logger.warn("[account-connectors] state read failed", error);
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A pending sign-in finishes in the browser: poll until the Host reports done or failed.
  const pending = state?.accounts.some((view) => view.signIn?.state === "pending") ?? false;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void refresh(), options.pollPendingMs ?? 1_500);
    return () => window.clearInterval(timer);
  }, [pending, options.pollPendingMs, refresh]);

  const unavailable = () => Promise.reject(new Error("Account connectors are not available on this host."));
  return {
    state,
    available: Boolean(service),
    refresh,
    run: async (command) => {
      if (!service) return unavailable();
      const result = await service.run(command);
      if (alive.current) setState(result.state);
      return result;
    },
    previewSignIn: (accountId) => (service ? service.previewSignIn(accountId) : unavailable()),
    startSignIn: async (accountId) => {
      if (!service) return unavailable();
      const status = await service.startSignIn(accountId);
      await refresh();
      return status;
    },
    signInStatus: (accountId) => (service ? service.signInStatus(accountId) : unavailable()),
    cancelSignIn: async (accountId) => {
      if (!service) return unavailable();
      await service.cancelSignIn(accountId);
      await refresh();
    },
  };
}
