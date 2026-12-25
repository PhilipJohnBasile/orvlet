/**
 * Opening ssh2 clients with host key verification and optional jump hosts
 * (specs/ssh-host-key-verification.md, specs/ssh-jump-host-routing.md). Every ssh2 connection
 * Orvlet makes goes through `connectSshClient`, so no path skips the host key check.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { Duplex } from "node:stream";
import type { Client as SSHClient, ConnectConfig } from "ssh2";
import { createSshClient } from "./sshClientFactory.js";
import {
  buildSSHConnectConfig,
  createKeyboardInteractiveResponder,
  normalizeSSHConnectError,
} from "./sshAuth.js";
import { applySshHostKeyVerification, type SshHostKeyCheckOptions } from "./sshHostKeyVerification.js";

export interface SshEndpoint {
  host: string;
  port?: number;
  username: string;
  privateKey?: string | Buffer;
  passphrase?: string;
  password?: string;
  agent?: string;
  /** Forward the local SSH agent (never set on jump hosts). */
  forwardAgent?: boolean;
}

export interface SshJumpRoute {
  /** The stream to the final host, carried by the last hop. */
  sock: Duplex;
  /** Hop descriptions for logs, e.g. `user@bastion:22`. */
  hops: string[];
  close(): void;
}

/** Reads a private key path (`~` expanded) for an endpoint. */
export async function readSshPrivateKey(path: string | undefined): Promise<Buffer | undefined> {
  const trimmed = path?.trim();
  if (!trimmed) return undefined;
  return readFile(trimmed.replace(/^~(?=$|\/)/u, homedir()));
}

function describeEndpoint(endpoint: SshEndpoint): string {
  return `${endpoint.username}@${endpoint.host}:${endpoint.port ?? 22}`;
}

/**
 * Connects one ssh2 client (optionally over `sock`) after installing the host key verifier.
 * Rejects with the host key refusal when the key was refused, else with a normalized SSH error.
 */
export async function connectSshClient(
  client: SSHClient,
  endpoint: SshEndpoint,
  options: SshHostKeyCheckOptions & { sock?: Duplex; configure?: (config: ConnectConfig) => void } = {},
): Promise<void> {
  const config = buildSSHConnectConfig(endpoint);
  if (options.sock) config.sock = options.sock;
  options.configure?.(config);
  const check = await applySshHostKeyVerification(config, endpoint.host, endpoint.port ?? 22, options);
  if (endpoint.password) {
    (client as unknown as { on(event: string, listener: (...args: unknown[]) => void): void }).on(
      "keyboard-interactive",
      createKeyboardInteractiveResponder(endpoint.password) as unknown as (...args: unknown[]) => void,
    );
  }
  await new Promise<void>((resolve, reject) => {
    const onReady = () => {
      client.off("error", onError);
      resolve();
    };
    const onError = (error: unknown) => {
      client.off("ready", onReady);
      reject(check.takeRefusal() ?? normalizeSSHConnectError(error));
    };
    client.once("ready", onReady);
    client.once("error", onError);
    client.connect(config);
  });
}

function forwardOut(client: SSHClient, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut("127.0.0.1", 0, host, port, (error, stream) => (error ? reject(error) : resolve(stream)));
  });
}

/**
 * Connects through each jump host in order (like `ssh -J hop1,hop2 target`) and returns the stream
 * to `target`. Every hop's host key is verified like a direct connection. No ProxyCommand is run.
 */
export async function openSshJumpRoute(
  jumpHosts: readonly SshEndpoint[],
  target: { host: string; port?: number },
  options: SshHostKeyCheckOptions = {},
): Promise<SshJumpRoute> {
  const clients: SSHClient[] = [];
  const close = () => {
    for (const client of [...clients].reverse()) client.end();
  };
  let sock: Duplex | undefined;
  try {
    for (let index = 0; index < jumpHosts.length; index += 1) {
      const hop = jumpHosts[index]!;
      const client = createSshClient();
      // A hop that drops later closes the forwarded stream; the final connection reports that.
      client.on("error", () => undefined);
      clients.push(client);
      try {
        await connectSshClient(client, hop, { ...options, ...(sock ? { sock } : {}) });
      } catch (error) {
        const normalized = error instanceof Error ? error : new Error(String(error));
        if ((normalized as { code?: string }).code === "SSH_HOST_KEY_REFUSED") throw normalized;
        throw new Error(`Jump host ${describeEndpoint(hop)} failed: ${normalized.message}`);
      }
      const next = jumpHosts[index + 1] ?? target;
      try {
        sock = await forwardOut(client, next.host, next.port ?? 22);
      } catch (error) {
        throw new Error(
          `Jump host ${describeEndpoint(hop)} could not open a connection to ${next.host}:${next.port ?? 22}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    close();
    throw error;
  }
  if (!sock) throw new Error("A jump route needs at least one jump host");
  return { sock, hops: jumpHosts.map(describeEndpoint), close };
}

/** A connected client over an optional jump route; `close` ends the client and every hop. */
export async function openSshSession(
  endpoint: SshEndpoint,
  options: SshHostKeyCheckOptions & { jumpHosts?: readonly SshEndpoint[] } = {},
): Promise<{ client: SSHClient; close(): void }> {
  const route = options.jumpHosts && options.jumpHosts.length > 0 ? await openSshJumpRoute(options.jumpHosts, endpoint, options) : null;
  const client = createSshClient();
  client.on("error", () => undefined);
  try {
    await connectSshClient(client, endpoint, { ...options, ...(route ? { sock: route.sock } : {}) });
  } catch (error) {
    client.end();
    route?.close();
    throw error;
  }
  return {
    client,
    close: () => {
      client.end();
      route?.close();
    },
  };
}
