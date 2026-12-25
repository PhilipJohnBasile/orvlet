// TCP and TLS connections for the account connectors' IMAP and SMTP clients
// (specs/account-connectors.md): implicit TLS, STARTTLS upgrades and plain connections, which the
// account settings allow only for loopback and private network hosts. Certificates are verified
// against the system roots; tests pass their own root with `tlsCa`.
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { isPrivateNetworkHost } from "@orvlet/shared";
import { accountError } from "./accountErrors.js";

export interface MailSocketOptions {
  host: string;
  port: number;
  security: "tls" | "starttls" | "none";
  signal: AbortSignal;
  /** An extra trusted root (tests); production uses the system's roots only. */
  tlsCa?: string | Buffer;
}

function hostName(host: string): string {
  return host.replace(/^\[|\]$/gu, "");
}

function settleOnAbort<T>(signal: AbortSignal, socket: Socket, promise: Promise<T>): Promise<T> {
  if (signal.aborted) {
    socket.destroy();
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      socket.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Opens the connection the security setting asks for (STARTTLS starts plain; the client upgrades). */
export function openMailSocket(options: MailSocketOptions): Promise<Socket> {
  const host = hostName(options.host);
  if (options.security === "none" && !isPrivateNetworkHost(host)) {
    return Promise.reject(accountError("invalid", "A connection without TLS is allowed only to this Mac or a private network address."));
  }
  if (options.security === "tls") {
    const socket = connectTls({
      host,
      port: options.port,
      ...(isIP(host) ? {} : { servername: host }),
      ...(options.tlsCa ? { ca: options.tlsCa } : {}),
      minVersion: "TLSv1.2",
    });
    return settleOnAbort(options.signal, socket, new Promise((resolve, reject) => {
      socket.once("secureConnect", () => resolve(socket));
      socket.once("error", reject);
    }));
  }
  const socket = connectTcp({ host, port: options.port });
  return settleOnAbort(options.signal, socket, new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  }));
}

/** Upgrades a plain connection after the server accepted STARTTLS. */
export function upgradeToTls(socket: Socket, options: MailSocketOptions): Promise<TLSSocket> {
  const host = hostName(options.host);
  const secured = connectTls({
    socket,
    ...(isIP(host) ? {} : { servername: host }),
    ...(options.tlsCa ? { ca: options.tlsCa } : {}),
    minVersion: "TLSv1.2",
  });
  return settleOnAbort(options.signal, secured, new Promise((resolve, reject) => {
    secured.once("secureConnect", () => resolve(secured));
    secured.once("error", reject);
  }));
}
