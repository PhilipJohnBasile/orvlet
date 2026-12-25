// An in-test FTP server written in Node for Remote Files tests (specs/remote-files.md, "FTP"). It
// serves a scratch folder on 127.0.0.1 with the commands Remote Files uses: USER/PASS, TYPE, PWD,
// EPSV/PASV, MLSD, RETR, STOR, RNFR/RNTO, MKD, DELE, RMD, QUIT. Options turn EPSV off and make PASV
// name a different address, to check the client connects only to the control connection's host.
// Probe options: an idle timeout that closes quiet control connections, slow or truncated
// downloads, refused renames into chosen names, hostile replies, and dropping every connection.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink } from "node:fs/promises";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { join, posix } from "node:path";
import { pipeline } from "node:stream/promises";

export interface TestFtpServer {
  host: string;
  port: number;
  /** Commands received, in order (PASS arguments are replaced by "***"). */
  commands: string[];
  /** Control connections accepted so far. */
  connections(): number;
  /** Control connections open right now. */
  openConnections(): number;
  /** Closes every control connection (the server keeps listening). */
  dropConnections(): void;
  stop(): Promise<void>;
}

function ftpTime(date: Date): string {
  return date.toISOString().replace(/[-:T]/gu, "").slice(0, 14);
}

export async function startTestFtpServer(options: {
  root: string;
  user?: string;
  password?: string;
  anonymous?: boolean;
  noEpsv?: boolean;
  /** Address to name in PASV replies (the client must ignore it). */
  pasvAddress?: string;
  /** Closes a control connection that sent no command for this long. */
  idleTimeoutMs?: number;
  /** RETR sends 1 KiB chunks this many ms apart. */
  slowRetrChunkDelayMs?: number;
  /** RETR of this virtual path sends only half the file, then this final reply. */
  truncateRetr?: { path: string; finalReply: string };
  /** RNTO to these virtual paths is refused with 553, the given number of times. */
  refuseRntoTo?: Map<string, number>;
  /** Sent right after the next PWD reply (hostile server probes). */
  hostileAfterPwd?: string;
  /** NOOP is answered twice. */
  doubleNoop?: boolean;
  /** NOOP is answered with this line instead of 200. */
  noopReply?: string;
  /** MLSD lines carry no size fact. */
  mlsdWithoutSize?: boolean;
  /** DELE of a matching virtual path is refused with 550. */
  refuseDeleMatching?: RegExp;
  /** The first EPSV this server receives gets this stray reply before its real one. */
  strayBeforeFirstEpsv?: string;
  /** Connections after the first wait this long before the greeting. */
  greetingDelayAfterFirstMs?: number;
}): Promise<TestFtpServer> {
  const commands: string[] = [];
  let accepted = 0;
  let strayPending = options.strayBeforeFirstEpsv;
  const sockets = new Set<Socket>();
  const dataServers = new Set<Server>();

  const handle = (control: Socket) => {
    accepted += 1;
    sockets.add(control);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const touch = () => {
      if (!options.idleTimeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        control.end("421 Idle timeout\r\n");
        control.destroy();
      }, options.idleTimeoutMs);
    };
    touch();
    control.on("close", () => {
      if (idleTimer) clearTimeout(idleTimer);
    });
    control.on("close", () => sockets.delete(control));
    control.on("error", () => undefined);
    let user = "";
    let authed = false;
    let renameFrom: string | null = null;
    let pendingData: Promise<Socket> | null = null;
    const reply = (text: string) => control.write(`${text}\r\n`);
    const resolvePath = (argument: string) => {
      const virtual = posix.normalize(posix.join("/", argument || "."));
      return { virtual, real: join(options.root, ...virtual.split("/").filter(Boolean)) };
    };
    const openPassive = async (): Promise<number> => {
      const dataServer = createServer();
      dataServers.add(dataServer);
      pendingData = new Promise<Socket>((resolve) => {
        dataServer.once("connection", (socket) => {
          socket.on("error", () => undefined);
          dataServer.close(() => dataServers.delete(dataServer));
          resolve(socket);
        });
      });
      await new Promise<void>((resolve) => dataServer.listen(0, "127.0.0.1", resolve));
      return (dataServer.address() as AddressInfo).port;
    };
    const takeData = async (): Promise<Socket | null> => {
      const waiting = pendingData;
      pendingData = null;
      if (!waiting) {
        reply("425 Use EPSV or PASV first");
        return null;
      }
      return waiting;
    };
    let buffer = "";
    let chain = Promise.resolve();
    control.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        chain = chain.then(() => run(line)).catch((error: unknown) => {
          reply(`550 ${String(error).split("\n")[0]}`);
        });
      }
    });
    const run = async (line: string) => {
      const space = line.indexOf(" ");
      const verb = (space >= 0 ? line.slice(0, space) : line).toUpperCase();
      const argument = space >= 0 ? line.slice(space + 1) : "";
      commands.push(verb === "PASS" ? "PASS ***" : line);
      touch();
      if (verb === "USER") {
        user = argument;
        reply("331 Password required");
        return;
      }
      if (verb === "PASS") {
        const anonymous = options.anonymous && user === "anonymous";
        authed = anonymous || (user === options.user && argument === options.password);
        reply(authed ? "230 Logged in" : "530 Login incorrect");
        return;
      }
      if (verb === "QUIT") {
        reply("221 Bye");
        control.end();
        return;
      }
      if (!authed) {
        reply("530 Not logged in");
        return;
      }
      switch (verb) {
        case "OPTS":
        case "TYPE":
          reply("200 OK");
          return;
        case "NOOP":
          if (options.noopReply) reply(options.noopReply);
          else if (options.doubleNoop) control.write("200 NOOP ok\r\n200 NOOP ok\r\n");
          else reply("200 NOOP ok");
          return;
        case "PWD":
          // The hostile text goes in the same write, so it arrives while the client is connecting.
          control.write(`257 "/" is the current folder\r\n${options.hostileAfterPwd ?? ""}`);
          return;
        case "EPSV":
          if (strayPending) {
            control.write(`${strayPending}\r\n`);
            strayPending = undefined;
          }
          if (options.noEpsv) reply("502 EPSV not implemented");
          else reply(`229 Entering Extended Passive Mode (|||${await openPassive()}|)`);
          return;
        case "PASV": {
          const port = await openPassive();
          const address = (options.pasvAddress ?? "127.0.0.1").split(".").join(",");
          reply(`227 Entering Passive Mode (${address},${Math.floor(port / 256)},${port % 256})`);
          return;
        }
        case "MLSD": {
          const data = await takeData();
          if (!data) return;
          const { real } = resolvePath(argument);
          let names: string[];
          try {
            names = await readdir(real);
          } catch {
            data.destroy();
            reply("550 No such folder");
            return;
          }
          reply("150 Listing");
          const lines = ["type=cdir;modify=20260101000000; ."];
          for (const name of names) {
            const info = await stat(join(real, name));
            const sizeFact = options.mlsdWithoutSize ? "" : `size=${info.size};`;
            lines.push(`type=${info.isDirectory() ? "dir" : "file"};${sizeFact}modify=${ftpTime(info.mtime)}; ${name}`);
          }
          data.end(`${lines.join("\r\n")}\r\n`);
          await new Promise((resolve) => data.once("close", resolve));
          reply("226 Done");
          return;
        }
        case "RETR": {
          const data = await takeData();
          if (!data) return;
          const { real } = resolvePath(argument);
          try {
            if (!(await stat(real)).isFile()) throw new Error("not a file");
          } catch {
            data.destroy();
            reply("550 No such file");
            return;
          }
          reply("150 Sending");
          const { virtual } = resolvePath(argument);
          if (options.truncateRetr?.path === virtual) {
            const whole = await readFile(real);
            data.end(whole.subarray(0, Math.floor(whole.length / 2)));
            await new Promise((resolve) => data.once("close", resolve));
            reply(options.truncateRetr.finalReply);
            return;
          }
          if (options.slowRetrChunkDelayMs) {
            const whole = await readFile(real);
            for (let offset = 0; offset < whole.length; offset += 1024) {
              data.write(whole.subarray(offset, offset + 1024));
              await new Promise((resolve) => setTimeout(resolve, options.slowRetrChunkDelayMs));
            }
            data.end();
            await new Promise((resolve) => data.once("close", resolve));
            reply("226 Done");
            return;
          }
          await pipeline(createReadStream(real), data);
          reply("226 Done");
          return;
        }
        case "STOR": {
          const data = await takeData();
          if (!data) return;
          const { real } = resolvePath(argument);
          reply("150 Receiving");
          await pipeline(data, createWriteStream(real));
          reply("226 Done");
          return;
        }
        case "RNFR":
          await stat(resolvePath(argument).real);
          renameFrom = resolvePath(argument).real;
          reply("350 Ready");
          return;
        case "RNTO": {
          if (!renameFrom) {
            reply("503 RNFR first");
            return;
          }
          const target = resolvePath(argument).real;
          const refusals = options.refuseRntoTo?.get(resolvePath(argument).virtual) ?? 0;
          if (refusals > 0) {
            options.refuseRntoTo!.set(resolvePath(argument).virtual, refusals - 1);
            renameFrom = null;
            reply("553 Refused by the test server");
            return;
          }
          const exists = await stat(target).then(
            () => true,
            () => false,
          );
          if (exists) {
            renameFrom = null;
            reply("553 Target exists");
            return;
          }
          await rename(renameFrom, target);
          renameFrom = null;
          reply("250 Renamed");
          return;
        }
        case "MKD": {
          const { virtual, real } = resolvePath(argument);
          await mkdir(real);
          reply(`257 "${virtual}" created`);
          return;
        }
        case "DELE":
          if (options.refuseDeleMatching?.test(resolvePath(argument).virtual)) {
            reply("550 Refused by the test server");
            return;
          }
          await unlink(resolvePath(argument).real);
          reply("250 Deleted");
          return;
        case "RMD":
          await rmdir(resolvePath(argument).real);
          reply("250 Removed");
          return;
        default:
          reply("502 Not implemented");
      }
    };
    if (accepted > 1 && options.greetingDelayAfterFirstMs) {
      setTimeout(() => reply("220 Test FTP server ready"), options.greetingDelayAfterFirstMs);
    } else reply("220 Test FTP server ready");
  };

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    commands,
    connections: () => accepted,
    openConnections: () => sockets.size,
    dropConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      for (const dataServer of dataServers) dataServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
