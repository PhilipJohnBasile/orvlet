// The host side of the local socket transport (specs/client-protocol-extensions.md, row 1816): it
// serves one protocol connection and one agent per accepted client, behind the authentication gate.
// The transport itself (Unix socket, loopback WebSocket) lives in the CLI package.
import { AcpAgent } from "./agent.js";
import { AcpConnection } from "./connection.js";
import { AcpAuthGate, loadAcpListenSecret } from "./listener-auth.js";

/** Limits of the local socket transport. */
export const ACP_LISTEN_MAX_CONNECTIONS = 4;
export const ACP_LISTEN_MAX_IN_FLIGHT = 64;

/** What a transport needs to serve connections of a running agent process. */
export interface AcpListenerHost {
  /** True once the provider registry and session store are open. */
  isReady(): boolean;
  /** Reserves a connection slot; undefined when the listener is at its limit (answer busy). */
  admit(): (() => void) | undefined;
  /** Serves one accepted connection until it closes. Requires a valid token before `initialize`. */
  serveConnection(connection: {
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
    /** A bearer token the transport already received (a WebSocket upgrade's Authorization header). */
    presentedToken?: string;
  }): Promise<void>;
}

export interface AcpListenerHandle {
  /** Resolves when the listener stopped by itself. */
  closed: Promise<void>;
  close(): Promise<void>;
}

export type AcpListenerFactory = (host: AcpListenerHost) => Promise<AcpListenerHandle>;

export interface ServeListenerInput {
  listener: AcpListenerFactory;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  logger: { warn(message: string, context?: Record<string, unknown>): void };
  makeAgent: (connection: AcpConnection) => AcpAgent;
  signal?: AbortSignal;
  track: (agent: AcpAgent) => void;
  untrack: (agent: AcpAgent) => void;
}

/** Runs the socket transport: one protocol connection and agent per accepted client (row 1816). */
export async function serveListener(input: ServeListenerInput): Promise<void> {
  const secret = await loadAcpListenSecret(input.env);
  let ready = false;
  let active = 0;
  const serving = new Set<Promise<void>>();
  const connections = new Set<AcpConnection>();
  const host: AcpListenerHost = {
    isReady: () => ready,
    admit: () => {
      if (active >= ACP_LISTEN_MAX_CONNECTIONS) return undefined;
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
      };
    },
    serveConnection: (accepted) => {
      const run = (async () => {
        const connection = new AcpConnection(
          accepted.input,
          accepted.output,
          { warn: (message, context) => input.logger.warn(message, context) },
          { maxInFlight: ACP_LISTEN_MAX_IN_FLIGHT, retryAfterMs: 1000 },
        );
        const agent = input.makeAgent(connection);
        input.track(agent);
        const gate = new AcpAuthGate(agent, {
          secret,
          isReady: () => ready,
          ...(accepted.presentedToken !== undefined ? { presentedToken: accepted.presentedToken } : {}),
        });
        gate.attach(connection);
        connection.start(gate);
        connections.add(connection);
        try {
          await connection.waitForClose();
        } finally {
          connections.delete(connection);
          await agent.closeAll().catch(() => undefined);
          input.untrack(agent);
        }
      })();
      serving.add(run);
      void run.finally(() => serving.delete(run));
      return run;
    },
  };
  const handle = await input.listener(host);
  ready = true;
  const aborted = new Promise<void>((resolveAbort) => {
    if (!input.signal) return;
    if (input.signal.aborted) resolveAbort();
    else input.signal.addEventListener("abort", () => resolveAbort(), { once: true });
  });
  await Promise.race([handle.closed, aborted]);
  ready = false;
  await handle.close().catch((error: unknown) => input.warn(`the listener did not close cleanly: ${String(error)}`));
  // No session outlives the listener: end every connection, then wait for its agent to close.
  for (const connection of connections) connection.close();
  await Promise.allSettled([...serving]);
}
