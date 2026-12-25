/**
 * Account connectors on this window's Local Host (specs/account-connectors.md). The implementation
 * (IMAP/SMTP, Slack, Google clients) loads on first use so Host startup does not load it; only
 * the public service methods are reachable over the service RPC, with validated arguments, and the
 * agent's requests arrive through `interaction/accountConnector` with the Host's own binding. The
 * same implementation names the project's accounts in each task's runtime preferences, so the
 * agent offers exactly the kinds and operations this Host answers.
 */
import type {
  AccountConnectorAgentHost,
  AccountConnectorSummariesHost,
  IAccountConnectorsService,
} from "@orvlet/services/account-connectors/accountConnectors";
import { accountConnectorsCommandSchema, accountIdSchema, type OrvletAccountConnectorRequestParams } from "@orvlet/shared/account-connectors";

type Implementation = import("@orvlet/server/account-connectors/accountConnectorsService.js").AccountConnectorsService;

export interface AccountConnectorsHostHandle {
  service: IAccountConnectorsService;
  handleAgentRequest: AccountConnectorAgentHost;
  /** The project's accounts for a task's runtime preferences (names and resources, never a secret). */
  summariesFor: AccountConnectorSummariesHost;
  dispose(): void;
}

export function createAccountConnectorsHost(options: {
  dataRoot: string;
  credentials: { load(key: string): Promise<string | null>; save(key: string, value: string): Promise<void>; delete(key: string): Promise<void> };
  fetch?: typeof fetch;
  isOffline: () => Promise<boolean>;
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}): AccountConnectorsHostHandle {
  let loading: Promise<Implementation> | null = null;
  let loaded: Implementation | null = null;
  let disposed = false;
  const load = (): Promise<Implementation> => {
    if (disposed) return Promise.reject(new Error("Account connectors are shutting down."));
    loading ??= import("@orvlet/server/account-connectors/accountConnectorsService.js").then(({ AccountConnectorsService }) => {
      loaded = new AccountConnectorsService({
        dataRoot: options.dataRoot,
        credentials: options.credentials,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        isOffline: options.isOffline,
        logger: {
          info: (message, details) => options.logger.info(message, details),
          warn: (message, details) => options.logger.warn(message, details),
        },
      });
      return loaded;
    });
    return loading;
  };

  const service: IAccountConnectorsService = {
    async getState() {
      return (await load()).getState(null);
    },
    async run(command) {
      return (await load()).run(null, accountConnectorsCommandSchema.parse(command));
    },
    async previewSignIn(accountId) {
      return (await load()).previewSignIn(accountIdSchema.parse(accountId));
    },
    async startSignIn(accountId) {
      return (await load()).startSignIn(accountIdSchema.parse(accountId));
    },
    async signInStatus(accountId) {
      return (await load()).signInStatus(accountIdSchema.parse(accountId));
    },
    async cancelSignIn(accountId) {
      return (await load()).cancelSignIn(accountIdSchema.parse(accountId));
    },
  };

  return {
    service,
    handleAgentRequest: async (params: OrvletAccountConnectorRequestParams, binding) => (await load()).handleAgentRequest(params, binding),
    summariesFor: async (projectKey) => (disposed ? [] : (await load()).summariesFor(projectKey)),
    dispose() {
      disposed = true;
      loaded?.dispose();
      loaded = null;
    },
  };
}
