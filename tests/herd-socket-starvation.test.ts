// Run with: pnpm exec tsx --test tests/herd-socket-starvation.test.ts
// specs/herd.md: processes without the token cannot hold every slot of either socket (half-open
// report clients, unauthenticated token-socket clients), and report text drops bidirectional and
// invisible formatting as well as escape sequences, in agent, message and source.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { HERDR_REPORT_MAX_CONNECTIONS } from "../packages/services/src/herd/adapters/herdrReportServer.ts";
import { stripTerminalControls } from "../packages/shared/src/herd-socket.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

const ch = (...codes: number[]) => String.fromCharCode(...codes);
// RLO, LRI, PDI, ZWSP, ZWJ, RLM, BOM, ALM, LS, PS, a lone high and a lone low surrogate.
const INVISIBLE = ch(0x202e, 0x2066, 0x2069, 0x200b, 0x200d, 0x200f, 0xfeff, 0x061c, 0x2028, 0x2029, 0xd800) + "x" + ch(0xdc00);

async function start(t: test.TestContext) {
  const base = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(base, "orvlet-herd-starve-"));
  const fixture = scriptedBackend();
  const server = await startHerdSocketServer({ folder: join(root, ".orvlet", "herd"), backend: fixture.backend, name: "herd-1", herdrReports: true, herdrName: "herdr-1" });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { ...fixture, server };
}

/** Resolves with the first answer line, then closes. */
function firstLine(path: string, lines: string[]): Promise<string> {
  return new Promise((done) => {
    const socket = createConnection(path);
    let buffer = "";
    socket.on("connect", () => socket.write(lines.join("")));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n")) socket.destroy();
    });
    socket.on("error", () => done("ERR"));
    socket.on("close", () => done(buffer.split("\n")[0] ?? ""));
  });
}
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const closedSoon = (socket: Socket, ms: number) =>
  new Promise<boolean>((done) => {
    if (socket.destroyed) return done(true);
    const timer = setTimeout(() => done(false), ms);
    socket.once("close", () => {
      clearTimeout(timer);
      done(true);
    });
  });

test("half-open report clients lose their slot shortly after their answer", async (t) => {
  const { server } = await start(t);
  const clients: Socket[] = [];
  for (let index = 0; index < HERDR_REPORT_MAX_CONNECTIONS; index += 1) {
    const socket = createConnection({ path: server.herdrSocketPath!, allowHalfOpen: true });
    socket.on("error", () => undefined);
    socket.on("connect", () => socket.write(line({ id: `p${index}`, method: "ping", params: {} })));
    clients.push(socket);
  }
  t.after(() => clients.forEach((socket) => socket.destroy()));
  // The half-open clients never close their side (and cannot see the server's close without
  // writing); what matters is that the server freed their slots.
  await new Promise((done) => setTimeout(done, 900));
  assert.equal(clients.filter((socket) => socket.destroyed).length, 0, "the clients themselves stayed half-open");
  const pings = await Promise.all(
    Array.from({ length: HERDR_REPORT_MAX_CONNECTIONS }, (_, index) => firstLine(server.herdrSocketPath!, [line({ id: `n${index}`, method: "ping", params: {} })])),
  );
  assert.ok(pings.every((answer) => answer.includes('"pong"')), `every slot is free again: ${JSON.stringify(pings)}`);
  const report = await firstLine(server.herdrSocketPath!, [line({ id: "r", method: "pane.report_agent", params: { pane_id: "w1:p3", source: "s", agent: "a", state: "blocked" } })]);
  assert.match(report, /"result":\{"type":"ok"\}/u, "reports are accepted again");
});

test("unauthenticated token-socket clients cannot take every slot from a token holder", async (t) => {
  const { server } = await start(t);
  const idle: Socket[] = [];
  for (let index = 0; index < 16; index += 1) {
    const socket = createConnection(server.socketPath);
    socket.on("error", () => undefined);
    idle.push(socket);
  }
  t.after(() => idle.forEach((socket) => socket.destroy()));
  await new Promise((done) => setTimeout(done, 200));
  const token = (await readFile(server.tokenPath, "utf8")).trim();
  const hello = await firstLine(server.socketPath, [line({ id: "h", method: "hello", params: { token } })]);
  assert.match(hello, /"type":"hello"/u, "a token holder still gets in while 16 clients wait without a token");
  const closed = await Promise.all(idle.map((socket) => closedSoon(socket, 1_800)));
  assert.equal(closed.filter(Boolean).length, 16, "unauthenticated clients are closed within the 1 s handshake deadline");
});

test("bidirectional and invisible characters are stripped from agent, message and source", async (t) => {
  assert.equal(stripTerminalControls(`ab${INVISIBLE}c`), "abxc");
  assert.equal(stripTerminalControls("emoji \u{1F600} stays"), "emoji \u{1F600} stays");
  const { server, reports } = await start(t);
  await firstLine(server.herdrSocketPath!, [line({ id: "r", method: "pane.report_agent", params: { pane_id: "w1:p3", source: `src${INVISIBLE}`, agent: `ag${INVISIBLE}ent`, state: "working", message: `me${INVISIBLE}ssage` } })]);
  const [, stored] = reports.at(-1)!;
  assert.equal(stored.agent, "agxent");
  assert.equal(stored.message, "mexssage");
  assert.equal(stored.source, "srcx");
});
