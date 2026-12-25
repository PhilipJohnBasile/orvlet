// Authentication of the local socket transport (specs/client-protocol-extensions.md, row 1816).
// A listener is off unless the user starts `orvlet acp --listen`. A client proves it may drive the
// agent with the capability token (the 32-byte secret kept in a mode-0600 file in the user's Orvlet
// folder) or with a short-lived signed bearer token derived from that secret. Nothing is fabricated:
// there is no account, no remote verifier and no token that works without the secret file.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AcpError } from "./protocol.js";
import type { AcpConnection, AcpRequestHandler, JsonRpcId } from "./connection.js";

export const ACP_LISTEN_SECRET_SEGMENTS = [".orvlet", "cli", "acp-listen.secret"] as const;
export const ACP_BEARER_PREFIX = "orvlet-acp.v1";
export const ACP_BEARER_DEFAULT_TTL_SECONDS = 300;
export const ACP_BEARER_MAX_TTL_SECONDS = 24 * 60 * 60;
/** JSON-RPC error code for "authenticate first" (specs/client-protocol-extensions.md). */
export const ACP_UNAUTHENTICATED_ERROR_CODE = -32000;
export const ACP_AUTH_MAX_FAILURES = 3;
/** JSON-RPC error code for `_orvlet/ready` while the agent is still starting. */
export const ACP_NOT_READY_ERROR_CODE = -32004;

export function resolveAcpListenSecretPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ...ACP_LISTEN_SECRET_SEGMENTS);
}

const SECRET_HEX = /^[0-9a-f]{64}$/u;

/** The secret as 32 bytes; created on first use. A secret file other users can read is refused. */
export async function loadAcpListenSecret(env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  const path = resolveAcpListenSecretPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const read = async (): Promise<Buffer | undefined> => {
    let text: string;
    try {
      text = (await readFile(path, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const info = await stat(path);
    if ((info.mode & 0o077) !== 0)
      throw new Error(`The listener secret file is readable by other users; fix its mode (chmod 600 ${path}) or delete it to create a new one.`);
    if (!SECRET_HEX.test(text)) throw new Error(`The listener secret file is not valid (${path}); delete it to create a new one.`);
    return Buffer.from(text, "hex");
  };
  const existing = await read();
  if (existing) return existing;
  const secret = randomBytes(32);
  try {
    // `wx` creates the file only if it does not exist, with the final mode from the start.
    await writeFile(path, `${secret.toString("hex")}\n`, { flag: "wx", mode: 0o600 });
    await chmod(path, 0o600);
    return secret;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = await read();
    if (!raced) throw error;
    return raced;
  }
}

function b64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

function sign(secret: Buffer, payload: string): Buffer {
  return createHmac("sha256", secret).update(`${ACP_BEARER_PREFIX}.${payload}`).digest();
}

/** A signed bearer token for the secret, valid for `ttlSeconds` (at most a day). */
export function mintAcpBearerToken(
  secret: Buffer,
  options: { ttlSeconds?: number; now?: number } = {},
): string {
  const ttl = Math.min(Math.max(1, Math.floor(options.ttlSeconds ?? ACP_BEARER_DEFAULT_TTL_SECONDS)), ACP_BEARER_MAX_TTL_SECONDS);
  const now = options.now ?? Date.now();
  const payload = b64url(Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + ttl, jti: randomBytes(8).toString("hex") })));
  return `${ACP_BEARER_PREFIX}.${payload}.${b64url(sign(secret, payload))}`;
}

function equalConstantTime(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Which kind of token this is, or undefined when it does not authenticate. Constant-time comparisons. */
export function verifyAcpToken(
  secret: Buffer,
  token: string | undefined,
  now: number = Date.now(),
): "capability" | "signed" | undefined {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return undefined;
  if (equalConstantTime(Buffer.from(token, "utf8"), Buffer.from(secret.toString("hex"), "utf8"))) return "capability";
  const parts = token.split(".");
  // orvlet-acp.v1.<payload>.<signature>
  if (parts.length !== 4 || `${parts[0]}.${parts[1]}` !== ACP_BEARER_PREFIX) return undefined;
  const payload = parts[2]!;
  const signature = Buffer.from(parts[3]!, "base64url");
  if (!equalConstantTime(signature, sign(secret, payload))) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown; jti?: unknown };
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return undefined;
    if (typeof claims.jti !== "string" || claims.jti.length < 8) return undefined;
  } catch {
    return undefined;
  }
  return "signed";
}

/** Methods answered before authentication; they carry no data. */

export interface AcpAuthGateOptions {
  secret: Buffer;
  isReady: () => boolean;
  /** A bearer token already presented on the transport (the WebSocket upgrade's Authorization header). */
  presentedToken?: string;
}

/** Wraps the agent: nothing but the probes and `_orvlet/authenticate` is served before a valid token. */
export class AcpAuthGate implements AcpRequestHandler {
  private authenticated = false;
  private failures = 0;
  private connection: Pick<AcpConnection, "close"> | undefined;

  constructor(
    private readonly inner: AcpRequestHandler,
    private readonly options: AcpAuthGateOptions,
  ) {
    if (options.presentedToken !== undefined && verifyAcpToken(options.secret, options.presentedToken)) this.authenticated = true;
  }

  attach(connection: Pick<AcpConnection, "close">): void {
    this.connection = connection;
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  async handleRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
    if (method === "_orvlet/health") return { status: "ok" };
    if (method === "_orvlet/ready") {
      if (!this.options.isReady()) throw new AcpError(ACP_NOT_READY_ERROR_CODE, "Not ready", { ready: false });
      return { status: "ready" };
    }
    if (method === "_orvlet/authenticate") {
      const token = (params as { token?: unknown } | null | undefined)?.token;
      const kind = verifyAcpToken(this.options.secret, typeof token === "string" ? token : undefined);
      if (kind) {
        this.authenticated = true;
        return { authenticated: true, tokenKind: kind };
      }
      return this.fail("The token is not valid.");
    }
    if (!this.authenticated) return this.fail("Unauthenticated: send _orvlet/authenticate with a token before initialize.");
    return this.inner.handleRequest(method, params, id);
  }

  handleNotification(method: string, params: unknown): void {
    // Notifications carry no reply, so an unauthenticated one is ignored; nothing runs for it.
    if (!this.authenticated) return;
    this.inner.handleNotification(method, params);
  }

  private fail(message: string): never {
    this.failures += 1;
    const last = this.failures >= ACP_AUTH_MAX_FAILURES;
    // The error is written before the connection closes (close is deferred to the next turn of the loop).
    if (last) setImmediate(() => this.connection?.close());
    throw new AcpError(ACP_UNAUTHENTICATED_ERROR_CODE, message, last ? { closing: true } : undefined);
  }
}

