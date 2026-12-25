/**
 * Layer 6: Remote -- abstract remote connection
 *
 * This layer lets VS Code connect to file systems over SSH, Docker, and WSL.
 *
 * Core idea:
 * 1. RemoteAuthority: a marker like "ssh+myserver" that identifies the remote environment
 * 2. RemoteAuthorityResolver: registered by an extension, resolves the authority into a real connection address
 * 3. RemoteSocketFactory: creates a socket according to the connection type
 * 4. URITransformer: converts file paths between client and server
 *
 * Connection flow:
 *   authority "ssh+myserver"
 *       ↓ (RemoteAuthorityResolver)
 *   { host: "1.2.3.4", port: 8080, token: "xxx" }
 *       ↓ (RemoteSocketFactory)
 *   ISocket (TCP/WebSocket)
 *       ↓ (PersistentProtocol)
 *   IMessagePassingProtocol (with ACK + Reconnected)
 *       ↓ (IPCClient)
 *   The remote channel can now be called!
 */

import { Emitter, IDisposable, toDisposable } from "./foundation.js";
import { ISocket } from "./protocol.js";
import { PersistentProtocol } from "./persistent-protocol.js";
import { IPCClient } from "./ipc.js";

// ============================================================================
// Remote Authority
// ============================================================================

/**
 * Types of remote connection
 */
export enum RemoteConnectionType {
  WebSocket = 0,
  Managed = 1,
}

/**
 * WebSocket connection: directly connects to host:port
 */
export class WebSocketRemoteConnection {
  readonly type = RemoteConnectionType.WebSocket;
  constructor(
    public readonly host: string,
    public readonly port: number,
  ) {}

  toString(): string {
    return `WebSocket(${this.host}:${this.port})`;
  }
}

/**
 * Connecting to: Passing ID Reference to an established connection (such as tunnel)
 */
export class ManagedRemoteConnection {
  readonly type = RemoteConnectionType.Managed;
  constructor(public readonly id: number) {}

  toString(): string {
    return `Managed(${this.id})`;
  }
}

export type RemoteConnection = WebSocketRemoteConnection | ManagedRemoteConnection;

/** Remote address after analysis */
export interface ResolvedAuthority {
  readonly authority: string;
  readonly connectTo: RemoteConnection;
  readonly connectionToken: string | undefined;
}

// ============================================================================
// Remote Authority Resolver
// ============================================================================

/**
 * IRemoteAuthorityResolver Responsible to authority The string is analyzed as the actual connection address.
 *
 * in VS Code This interface is achieved by remote extension:
 * - Remote-SSH Expanded registration "ssh" Type of resolver
 * - Remote-WSL Expanded registration "wsl" Type of resolver
 * - Dev Containers Expanded registration "dev-container" Type of resolver
 *
 * Every type of remote knows how to analyze its own authority Return to the linked address.
 */
export interface IRemoteAuthorityResolver {
  resolve(authority: string): Promise<ResolvedAuthority>;
}

/**
 * RemoteAuthorityResolverService Management of multiple resolver
 */
export class RemoteAuthorityResolverService {
  private resolvers = new Map<string, IRemoteAuthorityResolver>();

  /** Registered one authority Type of resolver */
  registerResolver(type: string, resolver: IRemoteAuthorityResolver): IDisposable {
    this.resolvers.set(type, resolver);
    return toDisposable(() => this.resolvers.delete(type));
  }

  /**
   * Analysis authority
   * @param authority as "ssh+myserver", "wsl+Ubuntu"
   */
  async resolveAuthority(authority: string): Promise<ResolvedAuthority> {
    // from authority extract the type from: ssh+myserver → ssh
    const plusIndex = authority.indexOf("+");
    const type = plusIndex >= 0 ? authority.substring(0, plusIndex) : authority;

    const resolver = this.resolvers.get(type);
    if (!resolver) {
      throw new Error(`No resolver registered for remote type: ${type}`);
    }

    return resolver.resolve(authority);
  }
}

// ============================================================================
// Remote Socket Factory
// ============================================================================

/**
 * ISocketFactory Create a specific type socket Connected
 */
export interface ISocketFactory<T extends RemoteConnectionType = RemoteConnectionType> {
  supports(connectTo: RemoteConnection & { type: T }): boolean;
  connect(connectTo: RemoteConnection & { type: T }, path: string, query: string): Promise<ISocket>;
}

/**
 * RemoteSocketFactoryService Managing different types of connections socket The factory.
 *
 * Design Model: Strategy Model
 * - Node.js Environmental Registration NodeSocketFactory (TCP socket)
 * - Browser Environment Registration BrowserSocketFactory (WebSocket)
 * - Every kind of RemoteConnectionType There can be a number of factories supports() The choice
 */
export class RemoteSocketFactoryService {
  private readonly factories: Map<RemoteConnectionType, ISocketFactory[]> = new Map();

  register<T extends RemoteConnectionType>(type: T, factory: ISocketFactory<T>): IDisposable {
    if (!this.factories.has(type)) {
      this.factories.set(type, []);
    }
    this.factories.get(type)!.push(factory as ISocketFactory);
    return toDisposable(() => {
      const list = this.factories.get(type);
      if (list) {
        const idx = list.indexOf(factory as ISocketFactory);
        if (idx >= 0) {
          list.splice(idx, 1);
        }
      }
    });
  }

  async connect(connectTo: RemoteConnection, path: string, query: string): Promise<ISocket> {
    const factories = this.factories.get(connectTo.type) || [];
    const factory = factories.find((f) => f.supports(connectTo as any));
    if (!factory) {
      throw new Error(`No socket factory found for ${connectTo}`);
    }
    return factory.connect(connectTo as any, path, query);
  }
}

// ============================================================================
// URI Transformer
// ============================================================================

/**
 * URI converter — convert file routes between the client and the server end.
 *
 * The question:
 * - client vscode-remote://ssh+myserver/home/user/file.txt Identification of remote files
 * - The server (on a remote machine) file:///home/user/file.txt Operating real documents
 *
 * The Conversion Rules:
 *   client → server:
 *     vscode-remote://authority/path → file:///path
 *     file:///local/path → vscode-local:///local/path
 *
 *   server → client:
 *     file:///path → vscode-remote://authority/path
 *     vscode-local:///local/path → file:///local/path
 */
export interface IURITransformer {
  /** client URI → server URI */
  transformIncoming(uri: SimpleURI): SimpleURI;
  /** server URI → client URI */
  transformOutgoing(uri: SimpleURI): SimpleURI;
}

/** simplified URI stated */
export interface SimpleURI {
  scheme: string;
  authority: string;
  path: string;
}

/**
 * Create one URI Converter
 * @param remoteAuthority remote authority The string, such as "ssh+myserver"
 */
export function createURITransformer(remoteAuthority: string): IURITransformer {
  return {
    transformIncoming(uri: SimpleURI): SimpleURI {
      // vscode-remote://authority/path → file:///path
      if (uri.scheme === "vscode-remote" && uri.authority === remoteAuthority) {
        return { scheme: "file", authority: "", path: uri.path };
      }
      // file:///local → vscode-local:///local
      if (uri.scheme === "file") {
        return { scheme: "vscode-local", authority: "", path: uri.path };
      }
      return uri;
    },

    transformOutgoing(uri: SimpleURI): SimpleURI {
      // file:///path → vscode-remote://authority/path
      if (uri.scheme === "file") {
        return { scheme: "vscode-remote", authority: remoteAuthority, path: uri.path };
      }
      // vscode-local:///local → file:///local
      if (uri.scheme === "vscode-local") {
        return { scheme: "file", authority: "", path: uri.path };
      }
      return uri;
    },
  };
}

// ============================================================================
// Remote agent connection — give all remote abstract to get up
// ============================================================================

/**
 * Re-connecting strategy
 */
const RECONNECT_DELAYS = [0, 5, 5, 10, 10, 10, 10, 10, 30]; // seconds

export interface RemoteConnectionState {
  type: "connected" | "reconnecting" | "disconnected";
}

/**
 * RemoteAgentConnection It is a full life cycle manager for remote connections.
 *
 * It connects all Remote Abstract of the layer:
 * 1. using RemoteAuthorityResolver Analysis of addresses
 * 2. using RemoteSocketFactory established socket
 * 3. using PersistentProtocol Added reliability
 * 4. Packed for IPCClient for the upper layer
 * 5. Automatically re-connecting after breaking
 */
export class RemoteAgentConnection implements IDisposable {
  private protocol: PersistentProtocol | null = null;
  private client: IPCClient<string> | null = null;

  private readonly _onDidStateChange = new Emitter<RemoteConnectionState>();
  readonly onDidStateChange = this._onDidStateChange.event;

  constructor(
    private readonly authority: string,
    private readonly resolverService: RemoteAuthorityResolverService,
    private readonly socketFactory: RemoteSocketFactoryService,
  ) {}

  /**
   * Connect and return IPCClient
   */
  async connect(): Promise<IPCClient<string>> {
    // Step 1: Analysis authority
    const resolved = await this.resolverService.resolveAuthority(this.authority);

    // Step 2: established socket
    const query = resolved.connectionToken ? `token=${resolved.connectionToken}` : "";
    const socket = await this.socketFactory.connect(resolved.connectTo, "/", query);

    // Step 3: using PersistentProtocol Packaging ( plus ACK + The ability to re-connect
    this.protocol = new PersistentProtocol(socket);

    // Step 4: Packed for IPCClient
    this.client = new IPCClient(this.protocol, this.authority);

    // Step 5: Listening to the link, triggering re-connection
    this.protocol.onSocketClose(() => {
      this._onDidStateChange.fire({ type: "reconnecting" });
      this.reconnect(resolved, 0);
    });

    this._onDidStateChange.fire({ type: "connected" });
    return this.client;
  }

  private async reconnect(resolved: ResolvedAuthority, attempt: number): Promise<void> {
    if (attempt >= RECONNECT_DELAYS.length) {
      this._onDidStateChange.fire({ type: "disconnected" });
      return;
    }

    const delay = RECONNECT_DELAYS[attempt] * 1000;
    await new Promise((r) => setTimeout(r, delay));

    try {
      const query = resolved.connectionToken ? `token=${resolved.connectionToken}` : "";
      const newSocket = await this.socketFactory.connect(resolved.connectTo, "/", query);

      // With the new socket to replace, PersistentProtocol It automatically returns unconfirmed messages
      this.protocol!.replaceSocket(newSocket);
      this._onDidStateChange.fire({ type: "connected" });
    } catch {
      this.reconnect(resolved, attempt + 1);
    }
  }

  dispose(): void {
    this.client?.dispose();
    this.protocol?.dispose();
    this._onDidStateChange.dispose();
  }
}
