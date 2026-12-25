/* oxlint-disable eslint(max-lines) -- One FTP client: the bounded control connection, reconnection, and the file operations on top of it. */
/**
 * Plain FTP for Remote Files (specs/remote-files.md, "FTP"): passive mode (EPSV, then PASV),
 * binary transfers, MLSD listings (LIST as a fallback), uploads to a partial name then RNFR/RNTO.
 * FTP sends the password in clear text, so only loopback and private network addresses are
 * allowed (checked after name resolution). Data connections always go to the control connection's
 * address, never to an address the server names.
 *
 * The control connection is kept alive with NOOP while idle, has a reply timeout except while a
 * transfer runs, and is reopened on the next action after it is lost. Everything a server sends is
 * bounded.
 */
import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { posix } from "node:path";
import { PassThrough, Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FTP_PRIVATE_NETWORK_MESSAGE, isPrivateNetworkHost, isSafeEntryName, type RemoteFileEntry } from "@orvlet/shared";
import { compareEntries, createMeter, TransferCancelledError, type FileSystemAdapter, type WriteOptions } from "./fileSystems.js";

export interface FtpTimeouts {
  /** NOOP interval while idle. */
  keepaliveMs: number;
  /** How long a command waits for its reply (not applied while a transfer runs). */
  replyTimeoutMs: number;
  /** A data connection without any bytes for this long fails. */
  dataIdleTimeoutMs: number;
}

export const DEFAULT_FTP_TIMEOUTS: FtpTimeouts = { keepaliveMs: 20_000, replyTimeoutMs: 30_000, dataIdleTimeoutMs: 60_000 };

export const FTP_RECONNECTED_NOTE = "Reconnected.";

/**
 * The success codes RFC 959 allows for each command. An error reply (4xx/5xx) always fits; any
 * other code means replies are out of step (specs/remote-files.md).
 */
const REPLY_FITS: Readonly<Record<string, readonly number[]>> = {
  USER: [230, 331, 332],
  PASS: [202, 230, 332],
  OPTS: [200, 202],
  TYPE: [200],
  NOOP: [200],
  PWD: [257],
  EPSV: [229],
  PASV: [227],
  MLSD: [125, 150],
  LIST: [125, 150],
  RETR: [125, 150],
  STOR: [125, 150],
  MKD: [257],
  RMD: [250],
  DELE: [250],
  RNFR: [350],
  RNTO: [250],
};
/** The reply that ends a transfer. */
const TRANSFER_END_FITS: readonly number[] = [226, 250];

export const FTP_LIMITS = {
  lineBytes: 8 * 1024,
  pendingBytes: 64 * 1024,
  replyLines: 1_000,
  listingBytes: 16 * 1024 * 1024,
  listingEntries: 100_000,
};

export interface FtpEndpointOptions {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  timeouts?: Partial<FtpTimeouts>;
}

export type FtpConnectionState = "connected" | "reconnecting" | "failed";

interface FtpReply {
  code: number;
  text: string;
}

/** `sizeKnown` is false when the listing gave no size (not the same as an empty file). */
type ListedItem = { name: string; type: RemoteFileEntry["type"]; size: number; sizeKnown: boolean; mtimeMs: number };

/** Orvlet's own partial, staged and set-aside names (`.<name>.orvlet-partial-…`); hidden from listings. */
export function isOrvletPartialName(name: string): boolean {
  return name.startsWith(".") && name.indexOf(".orvlet-partial-", 1) > 0;
}

export class FtpReplyError extends Error {
  constructor(
    readonly code: number,
    text: string,
    what: string,
  ) {
    super(`FTP ${what} failed: ${code} ${text.trim().slice(0, 200)}`);
    this.name = "FtpReplyError";
  }
}

/** Both the previous and the new file are kept (a replace failed and could not be undone). */
class FtpKeepBothError extends Error {}

/** Parses one MLSD line: `type=file;size=12;modify=20260930120000; name`. */
export function parseMlsdLine(line: string): ListedItem | null {
  const space = line.indexOf(" ");
  if (space < 0) return null;
  const facts = new Map<string, string>();
  for (const fact of line.slice(0, space).split(";")) {
    const eq = fact.indexOf("=");
    if (eq > 0) facts.set(fact.slice(0, eq).toLowerCase(), fact.slice(eq + 1));
  }
  const name = line.slice(space + 1);
  const kind = (facts.get("type") ?? "").toLowerCase();
  if (kind === "cdir" || kind === "pdir") return null;
  const type: RemoteFileEntry["type"] = kind === "dir" ? "directory" : kind === "file" ? "file" : kind.startsWith("os.unix=symlink") || kind.startsWith("os.unix=slink") ? "symlink" : "other";
  const sizeFact = facts.get("size");
  const size = sizeFact !== undefined && /^\d+$/u.test(sizeFact) ? Number(sizeFact) : null;
  return { name, type, size: size ?? 0, sizeKnown: size !== null, mtimeMs: parseFtpTime(facts.get("modify")) };
}

/** `YYYYMMDDHHMMSS[.sss]` in UTC. */
export function parseFtpTime(value: string | undefined): number {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?$/u.exec(value?.trim() ?? "");
  if (!match) return 0;
  const [, y, mo, d, h, mi, s, ms] = match;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number((ms ?? "0").padEnd(3, "0")));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Parses one Unix `ls -l` style LIST line (the fallback when MLSD is missing). */
export function parseUnixListLine(line: string, now = new Date()): ListedItem | null {
  const match = /^([dl-])[rwxsStT-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}|\d{4})\s+(.+)$/u.exec(line);
  if (!match) return null;
  const [, flag, size, month, day, timeOrYear, rest] = match;
  const monthIndex = MONTHS.indexOf(month!.toLowerCase());
  let mtimeMs = 0;
  if (monthIndex >= 0) {
    if (timeOrYear!.includes(":")) {
      const [hh, mm] = timeOrYear!.split(":").map(Number);
      let year = now.getUTCFullYear();
      if (Date.UTC(year, monthIndex, Number(day)) > now.getTime() + 86_400_000) year -= 1;
      mtimeMs = Date.UTC(year, monthIndex, Number(day), hh, mm);
    } else mtimeMs = Date.UTC(Number(timeOrYear), monthIndex, Number(day));
  }
  const name = flag === "l" ? rest!.split(" -> ")[0]! : rest!;
  return { name, type: flag === "d" ? "directory" : flag === "l" ? "symlink" : "file", size: Number(size), sizeKnown: true, mtimeMs };
}

/** Extracts the port from a 229 (EPSV) or 227 (PASV) reply; the address in a 227 reply is ignored. */
export function parsePassivePort(reply: FtpReply): number | null {
  if (reply.code === 229) {
    const match = /\(([^\d])\1\1(\d+)\1\)/u.exec(reply.text);
    return match ? Number(match[2]) : null;
  }
  if (reply.code === 227) {
    const match = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/u.exec(reply.text);
    return match ? Number(match[5]) * 256 + Number(match[6]) : null;
  }
  return null;
}

async function resolvePrivateAddress(hostname: string): Promise<string> {
  const host = hostname.replace(/^\[|\]$/gu, "");
  const literal = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || host.includes(":");
  const address = literal ? host : (await lookup(host)).address;
  if (!isPrivateNetworkHost(address)) throw new Error(FTP_PRIVATE_NETWORK_MESSAGE);
  return address;
}

/** One control connection: bounded line reading, reply timeouts, one conversation at a time. */
class FtpControl {
  private buffer = "";
  private lines: string[] = [];
  private pendingBytes = 0;
  private waiters: Array<() => void> = [];
  closed = false;
  closeError: Error | null = null;
  useEpsv = true;
  useMlsd = true;
  /** A transfer started (1xx) and its final reply has not been read yet. */
  transferOpen = false;
  onLost: ((error: Error) => void) | null = null;

  private constructor(
    private readonly socket: Socket,
    readonly address: string,
    readonly timeouts: FtpTimeouts,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(index + 1);
        if (line.length > FTP_LIMITS.lineBytes) return this.fail(new Error("The FTP server sent a reply line longer than 8 KiB."));
        this.lines.push(line);
        this.pendingBytes += line.length + 1;
      }
      if (this.buffer.length > FTP_LIMITS.lineBytes) return this.fail(new Error("The FTP server sent a reply line longer than 8 KiB."));
      if (this.pendingBytes + this.buffer.length > FTP_LIMITS.pendingBytes) {
        return this.fail(new Error("The FTP server sent more than 64 KiB of unrequested replies."));
      }
      this.wake();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("The FTP server closed the connection.")));
  }

  static async open(options: FtpEndpointOptions, timeouts: FtpTimeouts): Promise<FtpControl> {
    const address = await resolvePrivateAddress(options.host);
    const socket = await new Promise<Socket>((resolve, reject) => {
      const created = connect({ host: address, port: options.port ?? 21, timeout: timeouts.replyTimeoutMs });
      created.once("connect", () => {
        created.setTimeout(0);
        resolve(created);
      });
      created.once("timeout", () => created.destroy(new Error(`Could not reach the FTP server within ${timeouts.replyTimeoutMs / 1000} seconds.`)));
      created.once("error", reject);
    });
    const control = new FtpControl(socket, address, timeouts);
    try {
      control.expect(await control.readReply(), [220], "greeting");
      const user = options.username?.trim() || "anonymous";
      let reply = await control.command(`USER ${user}`);
      if (reply.code === 331) reply = await control.command(`PASS ${options.password ?? (user === "anonymous" ? "anonymous@" : "")}`);
      if (reply.code === 530) throw new Error(`FTP login failed (${reply.code} ${reply.text.trim()}): check the user name and password.`);
      control.expect(reply, [230, 202], "login");
      await control.command("OPTS UTF8 ON");
      control.expect(await control.command("TYPE I"), [200], "binary mode");
      return control;
    } catch (error) {
      control.close();
      throw error;
    }
  }

  /** Whether the server sent anything that no command has read yet. */
  hasUnreadReplies(): boolean {
    return this.lines.length > 0 || this.buffer.length > 0;
  }

  /** Closes the connection because replies can no longer be matched to commands. */
  drop(error: Error): void {
    this.fail(error);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    this.socket.destroy();
    this.wake();
    this.onLost?.(error);
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  private async nextLine(deadline: number | null): Promise<string> {
    while (this.lines.length === 0) {
      if (this.closed) throw this.closeError!;
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        if (deadline !== null) {
          const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          this.waiters.push(() => clearTimeout(timer));
        }
      });
      if (this.lines.length === 0 && deadline !== null && Date.now() >= deadline) {
        this.fail(new Error(`The FTP server did not answer within ${this.timeouts.replyTimeoutMs / 1000} seconds.`));
      }
    }
    const line = this.lines.shift()!;
    this.pendingBytes -= line.length + 1;
    return line;
  }

  /** Reads one (possibly multi-line) reply; `untimed` while a transfer runs. */
  async readReply(untimed = false): Promise<FtpReply> {
    const deadline = untimed ? null : Date.now() + this.timeouts.replyTimeoutMs;
    const first = await this.nextLine(deadline);
    const match = /^(\d{3})([ -])(.*)$/u.exec(first);
    if (!match) {
      this.fail(new Error(`Unexpected FTP reply: ${first.slice(0, 120)}`));
      throw this.closeError!;
    }
    const code = Number(match[1]);
    const text = [match[3]];
    if (match[2] === "-") {
      for (;;) {
        const line = await this.nextLine(deadline);
        if (line.startsWith(`${match[1]} `)) {
          text.push(line.slice(4));
          break;
        }
        text.push(line);
        if (text.length > FTP_LIMITS.replyLines) {
          this.fail(new Error("The FTP server sent a reply longer than 1,000 lines."));
          throw this.closeError!;
        }
      }
    }
    const reply = { code, text: text.join("\n") };
    if (code === 421) {
      // The server is closing the connection, whatever command this seemed to answer.
      this.fail(new Error(`The FTP server is closing the connection: 421 ${reply.text.trim().slice(0, 200)}`));
      throw this.closeError!;
    }
    return reply;
  }

  /** Closes the connection when a reply's code does not fit what it answers. */
  private checkFits(what: string, reply: FtpReply, fits: readonly number[] | undefined): void {
    if (reply.code >= 400 || fits === undefined || fits.includes(reply.code)) return;
    this.fail(new Error(`The FTP server answered ${what} with ${reply.code}, which does not fit it; replies are out of step, so the connection was reset.`));
    throw this.closeError!;
  }

  async command(line: string): Promise<FtpReply> {
    if (/[\r\n]/u.test(line)) throw new Error("Refused an FTP command with a line break");
    if (this.closed) throw this.closeError!;
    this.socket.write(`${line}\r\n`);
    const reply = await this.readReply();
    // Only the verb is named: a PASS argument never reaches a message.
    const verb = line.split(" ", 1)[0]!.toUpperCase();
    this.checkFits(verb, reply, REPLY_FITS[verb]);
    return reply;
  }

  /** Reads the reply that ends a transfer (no reply timeout: the data connection has its own). */
  async readTransferEnd(): Promise<FtpReply> {
    const reply = await this.readReply(true);
    this.transferOpen = false;
    this.checkFits("the end of a transfer", reply, TRANSFER_END_FITS);
    return reply;
  }

  expect(reply: FtpReply, codes: number[], what: string): FtpReply {
    if (!codes.includes(reply.code)) throw new FtpReplyError(reply.code, reply.text, what);
    return reply;
  }

  /** Opens a passive data connection to the control connection's address. */
  async openData(): Promise<Socket> {
    let port: number | null = null;
    if (this.useEpsv) {
      const reply = await this.command("EPSV");
      if (reply.code === 229) port = parsePassivePort(reply);
      // Only a refusal turns EPSV off for this session; a temporary failure tries PASV this once.
      else if (reply.code >= 500) this.useEpsv = false;
    }
    if (port === null) port = parsePassivePort(this.expect(await this.command("PASV"), [227], "passive mode"));
    if (port === null) throw new Error("The FTP server sent an unreadable passive mode reply.");
    const data = await new Promise<Socket>((resolve, reject) => {
      const socket = connect({ host: this.address, port: port! });
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
    data.setTimeout(this.timeouts.dataIdleTimeoutMs, () =>
      data.destroy(new Error(`The FTP data connection sent nothing for ${this.timeouts.dataIdleTimeoutMs / 1000} seconds.`)),
    );
    return data;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = new Error("The FTP connection was closed.");
    this.socket.end("QUIT\r\n");
    this.socket.destroy();
    this.wake();
  }
}

async function readBounded(socket: Socket, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of socket) {
    total += (chunk as Buffer).length;
    if (total > limit) {
      socket.destroy();
      throw new Error("The FTP listing is larger than 16 MiB.");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class FtpFileSystem implements FileSystemAdapter {
  readonly kind = "ftp" as const;
  private control: FtpControl | null;
  private queue: Promise<void> = Promise.resolve();
  private busy = 0;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private closedByUser = false;
  private homePath: string | undefined;
  /** Things the user should know that do not fail the action (the owner logs them). */
  onWarning: ((message: string) => void) | null = null;
  /** Connection state changes (the view shows them); set by the owner. */
  onStateChange: ((state: FtpConnectionState, detail?: string) => void) | null = null;

  private constructor(
    control: FtpControl,
    private readonly options: FtpEndpointOptions,
    private readonly timeouts: FtpTimeouts,
  ) {
    this.control = control;
    this.watch(control);
    this.keepalive = setInterval(() => this.sendKeepalive(), timeouts.keepaliveMs);
    this.keepalive.unref?.();
  }

  /** Connects, checks the address is private, and logs in (anonymous without a user name). */
  static async open(options: FtpEndpointOptions): Promise<FtpFileSystem> {
    const timeouts = { ...DEFAULT_FTP_TIMEOUTS, ...options.timeouts };
    return new FtpFileSystem(await FtpControl.open(options, timeouts), options, timeouts);
  }

  private watch(control: FtpControl): void {
    control.onLost = (error) => {
      if (this.closedByUser || this.control !== control) return;
      this.control = null;
      this.onStateChange?.("reconnecting", `The FTP connection was lost (${error.message}); the next action reconnects.`);
    };
  }

  private sendKeepalive(): void {
    if (this.busy > 0 || !this.control || this.control.closed) return;
    void this.exclusive(
      async (control) => {
        const reply = await control.command("NOOP");
        if (reply.code !== 200) control.drop(new Error(`The FTP server answered NOOP with ${reply.code}.`));
      },
      { reconnect: false },
    ).catch(() => undefined);
  }

  /** One conversation at a time; reconnects first when the connection was lost. */
  private exclusive<T>(run: (control: FtpControl) => Promise<T>, options: { reconnect?: boolean } = {}): Promise<T> {
    this.busy += 1;
    const result = this.queue.then(async () => {
      if (this.closedByUser) throw new Error("The FTP connection was closed.");
      // A reply nobody asked for (a NOOP answered twice, a 421 notice) would be taken as the answer
      // to this action's first command: start over on a new connection instead.
      if (this.control && !this.control.closed && this.control.hasUnreadReplies()) {
        this.control.drop(new Error("The FTP server sent a reply nobody asked for."));
      }
      let control = this.control;
      if (!control || control.closed) {
        // A keepalive never reconnects: only an action does (specs/remote-files.md).
        if (options.reconnect === false) throw new Error("The FTP connection was lost.");
        try {
          control = await FtpControl.open(this.options, this.timeouts);
          // Closed by the user while reconnecting: the new connection is not kept.
          if (this.closedByUser) {
            control.close();
            throw new Error("The FTP connection was closed.");
          }
        } catch (error) {
          if (this.closedByUser) throw error;
          const message = error instanceof Error ? error.message : String(error);
          this.onStateChange?.("failed", `Could not reconnect: ${message}`);
          throw error;
        }
        this.control = control;
        this.watch(control);
        this.onStateChange?.("connected", FTP_RECONNECTED_NOTE);
      }
      const active = control;
      try {
        return await run(active);
      } catch (error) {
        // The final reply of an interrupted transfer is still coming: it must not answer the next
        // command, so the connection is closed and the next action reconnects.
        if (active.transferOpen && !active.closed) {
          active.transferOpen = false;
          const message = error instanceof Error ? error.message : String(error);
          active.drop(new Error(`a transfer was interrupted (${message})`));
        }
        throw error;
      }
    });
    const done = () => {
      this.busy -= 1;
    };
    this.queue = result.then(done, done);
    return result;
  }

  private async listRaw(control: FtpControl, path: string): Promise<ListedItem[]> {
    const data = await control.openData();
    const reading = readBounded(data, FTP_LIMITS.listingBytes);
    reading.catch(() => undefined);
    const verb = control.useMlsd ? "MLSD" : "LIST";
    const start = await control.command(`${verb} ${path}`);
    if (control.useMlsd && (start.code === 500 || start.code === 502)) {
      data.destroy();
      control.useMlsd = false;
      return this.listRaw(control, path);
    }
    if (start.code >= 400) {
      data.destroy();
      throw new FtpReplyError(start.code, start.text, `listing ${path}`);
    }
    control.transferOpen = true;
    const text = await reading;
    control.expect(await control.readTransferEnd(), [226, 250], `listing ${path}`);
    const parse = control.useMlsd ? parseMlsdLine : (line: string) => parseUnixListLine(line);
    const items: ListedItem[] = [];
    for (const line of text.split(/\r?\n/u)) {
      if (!line) continue;
      const item = parse(line);
      if (item === null || !isSafeEntryName(item.name)) continue;
      items.push(item);
      if (items.length > FTP_LIMITS.listingEntries) throw new Error("The FTP listing has more than 100,000 entries.");
    }
    return items;
  }

  private async statWith(control: FtpControl, path: string): Promise<(RemoteFileEntry & { sizeKnown: boolean }) | null> {
    const clean = posix.normalize(path).replace(/(.)\/$/u, "$1");
    if (clean === "/") return { name: "/", path: "/", type: "directory", size: 0, sizeKnown: false, mtimeMs: 0 };
    let items: ListedItem[];
    try {
      items = await this.listRaw(control, posix.dirname(clean));
    } catch (error) {
      if (error instanceof FtpReplyError && error.code >= 500) return null;
      throw error;
    }
    const item = items.find((candidate) => candidate.name === posix.basename(clean));
    return item ? { ...item, path: clean } : null;
  }

  async home(): Promise<string> {
    this.homePath ??= await this.exclusive(async (control) => {
      const reply = control.expect(await control.command("PWD"), [257], "reading the current folder");
      return /"((?:[^"]|"")*)"/u.exec(reply.text)?.[1]?.replace(/""/gu, '"') || "/";
    });
    return this.homePath;
  }

  async list(path: string): Promise<RemoteFileEntry[]> {
    const items = await this.exclusive((control) => this.listRaw(control, path));
    return items
      .filter((item) => !isOrvletPartialName(item.name))
      .map(({ sizeKnown: _sizeKnown, ...item }) => ({ ...item, path: posix.join(path, item.name) }))
      .sort(compareEntries);
  }

  async stat(path: string): Promise<RemoteFileEntry | null> {
    const entry = await this.exclusive((control) => this.statWith(control, path));
    if (!entry) return null;
    const { sizeKnown: _sizeKnown, ...rest } = entry;
    return rest;
  }

  /**
   * The stream ends only after the server's final reply was a success and the byte count matched
   * the listed size; otherwise it fails, so the caller never keeps a truncated file.
   */
  async openRead(path: string, signal?: AbortSignal): Promise<Readable> {
    const output = new PassThrough();
    // An error after the stream was handed out reaches the consumer through `errored`; this
    // listener only keeps it from being an uncaught 'error' before the consumer attaches.
    output.on("error", () => undefined);
    let handedOut = false;
    let started!: () => void;
    let failed!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      started = resolve;
      failed = reject;
    });
    void this.exclusive(async (control) => {
      // A download cancelled while it waited (for example during a reconnect) never sends RETR.
      if (signal?.aborted) throw new TransferCancelledError();
      const expected = await this.statWith(control, path);
      if (expected && expected.type !== "file") throw new Error(`${path} is not a file`);
      const data = await control.openData();
      // Attached before RETR, so a cancel at any later moment stops the data connection.
      const abort = () => data.destroy(new TransferCancelledError());
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        signal.removeEventListener("abort", abort);
        data.destroy();
        throw new TransferCancelledError();
      }
      let start: FtpReply;
      try {
        start = await control.command(`RETR ${path}`);
      } catch (error) {
        signal?.removeEventListener("abort", abort);
        data.destroy();
        throw error;
      }
      if (start.code >= 400) {
        signal?.removeEventListener("abort", abort);
        data.destroy();
        throw new FtpReplyError(start.code, start.text, `downloading ${path}`);
      }
      control.transferOpen = true;
      handedOut = true;
      started();
      let received = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          callback(null, chunk);
        },
      });
      try {
        await pipeline(data, counter, output, { end: false });
      } finally {
        signal?.removeEventListener("abort", abort);
      }
      const reply = await control.readTransferEnd();
      if (reply.code !== 226 && reply.code !== 250) throw new FtpReplyError(reply.code, reply.text, `downloading ${path}`);
      // Without a listed size (not listed, or no size fact) only the final reply is checked.
      if (expected?.sizeKnown && received !== expected.size) {
        throw new Error(`The FTP download of ${path} was cut short: ${received} of ${expected.size} bytes arrived.`);
      }
      output.end();
    }).catch((error: unknown) => {
      // Before the stream is handed out the error goes back through openRead's promise only.
      if (!handedOut) failed(error);
      else output.destroy(error instanceof Error ? error : new Error(String(error)));
    });
    await ready;
    return output;
  }

  async writeAtomic(path: string, source: Readable, options: WriteOptions = {}): Promise<void> {
    if (options.signal?.aborted) throw new TransferCancelledError();
    await this.mkdirp(posix.dirname(path));
    const temp = posix.join(posix.dirname(path), `.${posix.basename(path)}.orvlet-partial-${randomUUID().slice(0, 8)}`);
    try {
      await this.exclusive(async (control) => {
        const data = await control.openData();
        const start = await control.command(`STOR ${temp}`);
        if (start.code >= 400) {
          data.destroy();
          throw new FtpReplyError(start.code, start.text, `uploading ${path}`);
        }
        control.transferOpen = true;
        await pipeline(source, createMeter(options), data as Writable, { signal: options.signal });
        control.expect(await control.readTransferEnd(), [226, 250], `uploading ${path}`);
      });
      await this.rename(temp, path, true);
    } catch (error) {
      // The upload is deleted only when the destination is safe (unchanged or restored).
      if (!(error instanceof FtpKeepBothError)) await this.exclusive((control) => control.command(`DELE ${temp}`)).catch(() => undefined);
      throw options.signal?.aborted ? new TransferCancelledError() : error;
    }
  }

  async mkdirp(path: string): Promise<void> {
    const clean = posix.normalize(path).replace(/\/$/u, "");
    if (!clean || clean === "/" || clean === ".") return;
    const existing = await this.stat(clean);
    if (existing?.type === "directory") return;
    if (existing) throw new Error(`${clean} exists and is not a folder`);
    await this.mkdirp(posix.dirname(clean));
    const reply = await this.exclusive((control) => control.command(`MKD ${clean}`));
    if (reply.code !== 257 && (await this.stat(clean))?.type !== "directory") throw new FtpReplyError(reply.code, reply.text, `creating ${clean}`);
  }

  async remove(path: string): Promise<void> {
    const entry = await this.stat(path);
    if (!entry) throw new Error(`${path} does not exist`);
    if (entry.type === "directory") {
      // Every entry, including Orvlet's hidden partial names: otherwise the folder cannot go.
      const children = await this.exclusive((control) => this.listRaw(control, entry.path));
      for (const child of children) await this.remove(posix.join(entry.path, child.name));
      await this.exclusive(async (control) => control.expect(await control.command(`RMD ${entry.path}`), [250], `deleting ${path}`));
    } else {
      await this.exclusive(async (control) => control.expect(await control.command(`DELE ${entry.path}`), [250], `deleting ${path}`));
    }
  }

  private async move(control: FtpControl, from: string, to: string): Promise<void> {
    control.expect(await control.command(`RNFR ${from}`), [350], `moving ${from}`);
    control.expect(await control.command(`RNTO ${to}`), [250], `moving ${from}`);
  }

  /**
   * Replacing an existing file: the old file is renamed aside, the new one into place, and only
   * then is the aside copy deleted. A failed rename puts the old file back.
   */
  async rename(from: string, to: string, replace = false): Promise<void> {
    const target = await this.stat(to);
    if (target && !replace) throw new Error(`${to} already exists`);
    await this.mkdirp(posix.dirname(to));
    await this.exclusive(async (control) => {
      if (!target || target.type === "directory") {
        await this.move(control, from, to);
        return;
      }
      const aside = posix.join(posix.dirname(to), `.${posix.basename(to)}.orvlet-partial-replaced-${randomUUID().slice(0, 8)}`);
      await this.move(control, to, aside);
      try {
        await this.move(control, from, to);
      } catch (error) {
        try {
          await this.move(control, aside, to);
        } catch {
          const message = error instanceof Error ? error.message : String(error);
          throw new FtpKeepBothError(`${message}. The previous file could not be put back: it is at ${aside}, and the new file at ${from}.`);
        }
        throw error;
      }
      const removed = await control.command(`DELE ${aside}`).catch(() => null);
      if (removed?.code !== 250) {
        this.onWarning?.(`The file ${to} was replaced, but the previous copy could not be deleted: it is at ${aside}.`);
      }
    });
  }

  join(...parts: string[]): string {
    return posix.join(...parts);
  }
  dirname(path: string): string {
    return posix.dirname(path);
  }
  basename(path: string): string {
    return posix.basename(path);
  }
  close(): void {
    this.closedByUser = true;
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    this.control?.close();
    this.control = null;
  }
}
