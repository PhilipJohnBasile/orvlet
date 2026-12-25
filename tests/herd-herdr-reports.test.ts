// herdr-compatible reports (specs/herd.md, "herdr-compatible reports", row 1436): with the Herd socket
// and the report option on, the Host serves a tokenless, report-only `herdr-<pid>.sock` and gives new
// terminals herdr's pane variables. A herdr integration (here the Orvlet CLI's own herdr reporter,
// apps/orvlet-cli/packages/tui/src/herdr-report.ts, run in a separate process with exactly the
// terminal's variables) then decides the pane's status through the real tracker. The socket refuses
// every method that could read or type into a terminal.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createHerdService } from "../packages/services/src/herd/adapters/createHerdService.ts";
import { isOrvletHerdrReportSocket, listHerdrSocketCandidates } from "../packages/services/src/herd/adapters/herdrDiscovery.ts";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

const REPO = resolve(import.meta.dirname, "..");

async function folder() {
  const base = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(base, "orvlet-herdr-"));
  return { root, folder: join(root, ".orvlet", "herd"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** One request on its own connection, as herdr's clients do; resolves with the answer and close. */
function oneShot(socketPath: string, request: Record<string, unknown>): Promise<{ answer: Record<string, unknown>; closed: boolean }> {
  return new Promise((done, fail) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => (buffer += chunk.toString("utf8")));
    socket.on("error", fail);
    socket.on("close", () => {
      const line = buffer.split("\n").find(Boolean);
      if (!line) fail(new Error("no answer"));
      else done({ answer: JSON.parse(line) as Record<string, unknown>, closed: true });
    });
  });
}

test("the report-only socket takes reports without a token and refuses everything else", async (t) => {
  const { folder: dir, cleanup } = await folder();
  const { backend, sent, reports } = scriptedBackend();
  const server = await startHerdSocketServer({ folder: dir, backend, name: "herd-1", herdrReports: true, herdrName: "herdr-1" });
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  assert.equal(server.herdrSocketPath, join(dir, "herdr-1.sock"));
  assert.equal((await stat(server.herdrSocketPath!)).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);

  const pong = await oneShot(server.herdrSocketPath!, { id: "p", method: "ping", params: {} });
  assert.equal((pong.answer.result as { type: string }).type, "pong");
  assert.equal(pong.closed, true, "one request per connection, as herdr");

  const report = await oneShot(server.herdrSocketPath!, {
    id: "r",
    method: "pane.report_agent",
    params: { pane_id: "w1:p3", source: "herdr:claude", agent: "claude", state: "blocked", message: "Approve?" },
  });
  assert.deepEqual(report.answer.result, { type: "ok" });
  assert.equal(reports.at(-1)![0], "3");
  assert.equal(reports.at(-1)![1].state, "blocked");
  assert.equal(reports.at(-1)![1].source, "herdr:claude");
  // herdr's `done` is accepted and recorded as idle, which the tracker latches as done.
  await oneShot(server.herdrSocketPath!, {
    id: "d",
    method: "pane.report_agent",
    params: { pane_id: "w1:p3", source: "herdr:claude", agent: "claude", state: "done" },
  });
  assert.equal(reports.at(-1)![1].state, "idle");

  const wrongPane = await oneShot(server.herdrSocketPath!, {
    id: "x",
    method: "pane.report_agent",
    params: { pane_id: "w2:p3", source: "s", agent: "a", state: "working" },
  });
  assert.equal((wrongPane.answer.error as { code: string }).code, "not_found");

  for (const method of ["pane.send_text", "agent.prompt", "pane.read", "pane.list", "workspace.list", "api.snapshot", "events.subscribe", "agent.wait", "hello"]) {
    const refused = await oneShot(server.herdrSocketPath!, {
      id: method,
      method,
      params: { pane_id: "w1:p3", target: "w1:p3", text: "escaped" },
    });
    assert.equal((refused.answer.error as { code: string }).code, "forbidden", method);
  }
  assert.deepEqual(sent, [], "nothing typed into a terminal");

  await server.close();
  await assert.rejects(stat(server.herdrSocketPath!), "closing removes the herdr-compatible socket");
});

test("without the option there is no herdr-compatible socket", async (t) => {
  const { folder: dir, cleanup } = await folder();
  const { backend } = scriptedBackend();
  const server = await startHerdSocketServer({ folder: dir, backend, name: "herd-2", herdrName: "herdr-2" });
  t.after(async () => {
    await server.close();
    await cleanup();
  });
  assert.equal(server.herdrSocketPath, undefined);
  await assert.rejects(stat(join(dir, "herdr-2.sock")));
});

test("Orvlet's own report socket is never discovered as a herdr session", async () => {
  assert.equal(isOrvletHerdrReportSocket("/Users/a/.orvlet/herd/herdr-123.sock"), true);
  assert.equal(isOrvletHerdrReportSocket("/Users/a/.config/herdr/herdr.sock"), false);
  const candidates = await listHerdrSocketCandidates({
    env: { HERDR_SOCKET_PATH: "/Users/a/.orvlet/herd/herdr-123.sock", XDG_CONFIG_HOME: "/nonexistent-config" },
    home: "/nonexistent-home",
  });
  assert.equal(candidates.some((candidate) => candidate.path.includes("/.orvlet/herd/")), false, JSON.stringify(candidates));
});

test("a herdr integration in a new terminal reports its pane's status through the Host", { timeout: 60_000 }, async (t) => {
  const { root, folder: dir, cleanup } = await folder();
  const settings = { herdSocketApi: true, herdSocketHerdrReports: false };
  let raw = "$ ";
  const service = createHerdService({
    readSettings: async () => settings,
    socketFolder: dir,
    env: { HOME: root, XDG_CONFIG_HOME: join(root, "config") },
    home: root,
    terminals: {
      listPaneSnapshots: () => [{ terminalId: "7", workspaceKey: "/work/app", cwd: "/work/app", pid: null, raw, cols: 80, rows: 24 }],
      onDynamicData: () => ({ dispose: () => undefined }),
      write: async ({ data }) => {
        raw += data;
      },
      visibleLines: (text: string) => text.split("\n"),
    },
  });
  t.after(async () => {
    await service.disposeAllAndWait();
    await cleanup();
  });

  await service.syncSocketApi();
  const pane = { workspaceKey: "/work/app", terminalId: "7" };
  const withoutReports = service.paneEnv(pane);
  assert.ok(withoutReports.ORVLET_HERD_SOCKET);
  assert.equal(withoutReports.HERDR_ENV, undefined, "herdr variables only with the option on");

  settings.herdSocketHerdrReports = true;
  await service.settingsChanged();
  const env = service.paneEnv(pane);
  assert.equal(env.HERDR_ENV, "1");
  assert.equal(env.HERDR_PANE_ID, env.ORVLET_HERD_PANE_ID);
  assert.equal(env.HERDR_WORKSPACE_ID, "w1");
  assert.match(env.HERDR_SOCKET_PATH!, /\/herd\/herdr-\d+\.sock$/u);
  assert.equal((await stat(env.HERDR_SOCKET_PATH!)).mode & 0o777, 0o600);

  await service.watchOrvletPanes();
  // A separate process with exactly the terminal's herdr variables (no token, no Orvlet variables)
  // runs the CLI's herdr reporter: working, then blocked.
  const script = `
    import { createHerdrReporter } from ${JSON.stringify(join(REPO, "apps/orvlet-cli/packages/tui/src/herdr-report.ts"))};
    const reporter = createHerdrReporter({ env: process.env });
    if (!reporter) { console.log("NO-REPORTER"); process.exit(3); }
    reporter.report(process.argv.at(-1));
    setTimeout(() => process.exit(0), 300);`;
  const runReporter = (state: string) =>
    new Promise<string>((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, state], {
        cwd: REPO,
        env: { PATH: process.env.PATH ?? "", HERDR_ENV: env.HERDR_ENV, HERDR_SOCKET_PATH: env.HERDR_SOCKET_PATH, HERDR_PANE_ID: env.HERDR_PANE_ID },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
      child.on("close", (code) => done(`${code}:${output}`));
    });
  assert.match(await runReporter("working"), /^0:/u);
  let views = await service.watchOrvletPanes();
  assert.equal(views[0]!.status, "working", JSON.stringify(views));
  assert.equal(views[0]!.message, "Orvlet is working");
  assert.match(await runReporter("blocked"), /^0:/u);
  views = await service.watchOrvletPanes();
  assert.equal(views[0]!.status, "blocked", JSON.stringify(views));
  assert.equal(raw, "$ ", "a report never types into the terminal");

  // Turning the option off closes the herdr-compatible socket; new terminals get no herdr variables.
  const oldPath = env.HERDR_SOCKET_PATH!;
  settings.herdSocketHerdrReports = false;
  await service.settingsChanged();
  assert.equal(service.paneEnv(pane).HERDR_ENV, undefined);
  await assert.rejects(stat(oldPath));
  assert.ok(service.paneEnv(pane).ORVLET_HERD_SOCKET, "the token socket stays on");
});
