// Run with: pnpm exec tsx --test tests/herd-herdr-reports-limits.test.ts
// Limits of the report-only herdr socket (specs/herd.md, "herdr-compatible reports"): its own
// connection cap and idle timeout (idle report connections never starve the token socket), a report
// rate limit, object-only params, and report text stored and listed without escape sequences.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runHerdCommand } from "../apps/orvlet-cli/packages/cli/src/herd-command.ts";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { HERDR_REPORT_BURST, HERDR_REPORT_MAX_CONNECTIONS } from "../packages/services/src/herd/adapters/herdrReportServer.ts";
import { stripTerminalControls } from "../packages/shared/src/herd-socket.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

const ESC = "\u001b]52;c;SGVsbG8=\u0007\u001b[2J\u001b(B\u0007\u009b";

async function server(t: test.TestContext) {
  const base = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(base, "orvlet-herdr-lim-"));
  const fixture = scriptedBackend();
  const started = await startHerdSocketServer({ folder: join(root, ".orvlet", "herd"), backend: fixture.backend, name: "herd-1", herdrReports: true, herdrName: "herdr-1" });
  t.after(async () => {
    await started.close();
    await rm(root, { recursive: true, force: true });
  });
  return { ...fixture, root, server: started };
}

/** One request; resolves with the first answer line (the token socket keeps connections open). */
function raw(path: string, line: string): Promise<string> {
  return new Promise((done) => {
    const socket = createConnection(path);
    let buffer = "";
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n")) socket.end();
    });
    socket.on("error", () => done("ERR"));
    socket.on("close", () => done(buffer.trim()));
  });
}
const call = async (path: string, request: Record<string, unknown>) => JSON.parse(await raw(path, `${JSON.stringify(request)}\n`)) as Record<string, any>;

test("stripTerminalControls removes escape sequences and controls", () => {
  assert.equal(stripTerminalControls(`evil${ESC}\tname\n`), "evil name ");
  assert.equal(stripTerminalControls("plain text"), "plain text");
});

test("idle report connections have their own cap and timeout and never block the token socket", async (t) => {
  const { server: s } = await server(t);
  const idle: Socket[] = [];
  for (let index = 0; index < 16; index += 1) {
    const socket = createConnection(s.herdrSocketPath!);
    socket.on("error", () => undefined);
    idle.push(socket);
  }
  t.after(() => idle.forEach((socket) => socket.destroy()));
  await new Promise((done) => setTimeout(done, 200));
  const closedEarly = idle.filter((socket) => socket.destroyed || socket.readyState === "closed").length;
  assert.ok(closedEarly >= 16 - HERDR_REPORT_MAX_CONNECTIONS, `connections beyond ${HERDR_REPORT_MAX_CONNECTIONS} are refused (${closedEarly} closed)`);
  const token = (await readFile(s.tokenPath, "utf8")).trim();
  const hello = JSON.parse(await raw(s.socketPath, `${JSON.stringify({ id: "h", method: "hello", params: { token } })}\n`)) as Record<string, any>;
  assert.equal(hello.result?.type, "hello", "the token socket still answers");
  await new Promise((done) => setTimeout(done, 2_400));
  assert.equal(idle.filter((socket) => !socket.destroyed && socket.readyState !== "closed").length, 0, "idle report connections time out");
  assert.equal((await call(s.herdrSocketPath!, { id: "p", method: "ping", params: {} })).result?.type, "pong", "slots are free again");
});

test("reports are rate limited and params must be an object", async (t) => {
  const { server: s, reports } = await server(t);
  for (const params of [[1, 2], "str", 5, null]) {
    const answer = await call(s.herdrSocketPath!, { id: "x", method: "pane.report_agent", params });
    assert.ok(answer.error, JSON.stringify(answer));
  }
  const before = reports.length;
  const answers = [];
  for (let index = 0; index < 60; index += 1) {
    answers.push(await call(s.herdrSocketPath!, { id: `f${index}`, method: "pane.report_agent", params: { pane_id: "w1:p3", source: "flood", agent: "a", state: index % 2 ? "working" : "blocked" } }));
  }
  const accepted = reports.length - before;
  const limited = answers.filter((answer) => answer.error?.code === "rate_limited").length;
  assert.ok(accepted <= HERDR_REPORT_BURST + 5, `accepted ${accepted}`);
  assert.ok(limited >= 30, `rate_limited ${limited}`);
  assert.equal((await call(s.herdrSocketPath!, { id: "p", method: "ping", params: {} })).result?.type, "pong", "ping is not limited");
  await new Promise((done) => setTimeout(done, 1_100));
  const later = await call(s.herdrSocketPath!, { id: "l", method: "pane.report_agent", params: { pane_id: "w1:p3", source: "flood", agent: "a", state: "idle" } });
  assert.deepEqual(later.result, { type: "ok" }, "the bucket refills");
});

test("report text is stored without escape sequences on both sockets, and herd list strips socket text", async (t) => {
  const { server: s, reports, backend } = await server(t);
  await call(s.herdrSocketPath!, { id: "e", method: "pane.report_agent", params: { pane_id: "w1:p3", source: "x", agent: `evil${ESC}`, state: "blocked", message: `m${ESC}` } });
  assert.equal(reports.at(-1)![1].agent, "evil");
  assert.equal(reports.at(-1)![1].message, "m");
  // The token socket stores the same.
  const token = (await readFile(s.tokenPath, "utf8")).trim();
  const answer = await new Promise<string>((done) => {
    const socket = createConnection(s.socketPath);
    let buffer = "";
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: "h", method: "hello", params: { token } })}\n${JSON.stringify({ id: "r", method: "pane.report_agent", params: { pane_id: "w1:p3", source: "y", agent: `bad${ESC}agent`, state: "working", message: `n${ESC}` } })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes('"id":"r"')) socket.end();
    });
    socket.on("close", () => done(buffer));
  });
  assert.match(answer, /"id":"r","result"/u);
  assert.equal(reports.at(-1)![1].agent, "badagent");
  assert.equal(reports.at(-1)![1].message, "n");
  // `orvlet herd list` prints socket text without controls (a backend that lists a hostile agent name).
  const panes = await backend.panes();
  panes[0]!.agent = `claude${ESC}`;
  panes[0]!.cwd = `/work/${ESC}api`;
  const stdout = new PassThrough();
  let out = "";
  stdout.on("data", (chunk) => (out += chunk));
  const code = await runHerdCommand({ argv: ["list"], stdout, stderr: new PassThrough(), env: { ORVLET_HERD_SOCKET: s.socketPath }, home: "/nonexistent" });
  assert.equal(code, 0);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u, JSON.stringify(out));
  assert.match(out, /^w1:p3\tworking\tclaude\t\/work\/api$/mu);
});
