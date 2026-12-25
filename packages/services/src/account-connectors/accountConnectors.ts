// Account connectors (specs/account-connectors.md): the renderer-facing contract of the Local
// Host's account service. Browser-safe: types and the channel descriptor only.
import { ServiceChannels } from "@orvlet/shared";
import type {
  AccountConnectorSummary,
  AccountConnectorsCommand,
  AccountConnectorsCommandResult,
  AccountConnectorsState,
  AccountSignInPreview,
  AccountSignInStatus,
  OrvletAccountConnectorRequestParams,
  OrvletAccountConnectorResponse,
} from "@orvlet/shared/account-connectors";
import { createServiceDescriptor } from "../descriptors.js";

export interface IAccountConnectorsService {
  /** Every account of this Host with its status; nothing is contacted. */
  getState(): Promise<AccountConnectorsState>;
  /** Save, remove, turn a project on or off, or check one account (one request for `check`). */
  run(command: AccountConnectorsCommand): Promise<AccountConnectorsCommandResult>;
  /** What the sign-in will do, shown before consent; makes no request and starts nothing. */
  previewSignIn(accountId: string): Promise<AccountSignInPreview>;
  /** Starts the one-time loopback listener and returns the URL the renderer opens in the system browser. */
  startSignIn(accountId: string): Promise<AccountSignInStatus>;
  signInStatus(accountId: string): Promise<AccountSignInStatus>;
  cancelSignIn(accountId: string): Promise<void>;
}
export const IAccountConnectorsService = createServiceDescriptor<IAccountConnectorsService>(ServiceChannels.AccountConnectors);

/**
 * The agent's `interaction/accountConnector` requests, answered by the Host that owns the accounts
 * with the runtime's own workspace binding (never the request's). Absent on Hosts without accounts.
 */
export type AccountConnectorAgentHost = (
  params: OrvletAccountConnectorRequestParams,
  binding: { workspaceKey: string; remote: boolean },
) => Promise<OrvletAccountConnectorResponse>;

/**
 * The accounts a task of `projectKey` (`workspaceIdentity?.trim() || workspacePath`) may use, for
 * its runtime preferences: names, resources and operations, never a secret. Supplied by the same
 * Host implementation that answers {@link AccountConnectorAgentHost}.
 */
export type AccountConnectorSummariesHost = (projectKey: string) => Promise<AccountConnectorSummary[]>;
