// Editor language servers of the Local Host (specs/lsp.md, "Editor language servers").
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  LanguageServerConnectRequest,
  LanguageServerConnectResult,
  LanguageServerInstallRequest,
  LanguageServerInstallResult,
  LanguageServerListing,
  LanguageServerReleaseRequest,
  LanguageServerSendRequest,
  LanguageServerStateEvent,
  LanguageServerVersionResult,
  LanguageServerWorkspace,
} from "@orvlet/shared/language-servers";
import { createServiceDescriptor } from "../descriptors.js";

export interface ILanguageServerService {
  /** Starts (or reuses) the server for a file of a local workspace. */
  connect(request: LanguageServerConnectRequest): Promise<LanguageServerConnectResult>;
  /** Relays one JSON-RPC message (JSON text) to the server. */
  send(request: LanguageServerSendRequest): Promise<void>;
  /** Stops the connection's server (the renderer's last editor using it closed). */
  release(request: LanguageServerReleaseRequest): Promise<void>;
  /** Every message from the server, as JSON text. */
  onDynamicMessage(connectionId: string): Event<string>;
  /** The connection's state; the current state is delivered first. */
  onDynamicState(connectionId: string): Event<LanguageServerStateEvent>;
  listServers(request?: Partial<LanguageServerWorkspace>): Promise<LanguageServerListing>;
  /** Explicit user action: runs the built-in's install or update command. */
  installServer(request: LanguageServerInstallRequest): Promise<LanguageServerInstallResult>;
  checkVersion(request: { name: string }): Promise<LanguageServerVersionResult>;
  setServerEnabled(request: { name: string; enabled: boolean }): Promise<void>;
  /** Clears the crash backoff and stops the server's running connections. */
  restartServer(request: { name: string }): Promise<void>;
  stopServer(request: { name: string }): Promise<{ stopped: number }>;
}

export const ILanguageServerService = createServiceDescriptor<ILanguageServerService>(ServiceChannels.LanguageServers);
