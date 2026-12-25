import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { MessageChannelMain, MessagePortMain } from "electron";
import { MilestoneHub } from "@orvlet/services/mcp-events";
import { milestonePortOpenSchema } from "@orvlet/shared/mcp-events-publisher";
import { serveMcpMilestonePort } from "../src/host/mcpMilestonePort.js";
import { createRemoteMcpMilestoneSource, windowMilestoneRoutes } from "../src/main/remoteMcp/remoteMcpMilestoneSource.js";

class CpuPort extends EventEmitter {
  constructor(private readonly port: MessagePort) {
    super();
    port.on("message", (data) => this.emit("message", { data }));
    port.on("close", () => this.emit("close"));
  }
  start() { this.port.start(); }
  close() { this.port.close(); }
  postMessage(value: unknown) { this.port.postMessage(value); }
}

function cpuChannel(): MessageChannelMain {
  const { port1, port2 } = new MessageChannel();
  return { port1: new CpuPort(port1), port2: new CpuPort(port2) } as unknown as MessageChannelMain;
}

test("Main routes a bounded private port to the exact Host and closes a follower on owner loss", { timeout: 5000 }, async (t) => {
  const hostOne = new MilestoneHub();
  const hostTwo = new MilestoneHub();
  const ownerOne = new AbortController();
  const ownerTwo = new AbortController();
  t.after(() => {
    ownerOne.abort();
    ownerTwo.abort();
    hostOne.close();
    hostTwo.close();
  });
  const bind = (workspaceKey: string, hub: MilestoneHub, owner: AbortController) => ({
    workspaceKeys: new Set([workspaceKey]),
    host: {
      postMessage(raw: unknown, ports?: MessagePortMain[]) {
        const open = milestonePortOpenSchema.parse(raw);
        assert.deepEqual(open.workspaces, [workspaceKey]);
        serveMcpMilestonePort(ports![0]!, hub, open, owner.signal);
      },
    },
  });
  const source = createRemoteMcpMilestoneSource(
    () => [bind("ssh:one", hostOne, ownerOne), bind("ssh:two", hostTwo, ownerTwo)],
    cpuChannel,
  );
  const name = "task.run_settled";
  const signal = new AbortController().signal;
  await assert.rejects(source.poll({ name, cursor: null }, [], signal), /one active milestone owner/u);
  await assert.rejects(source.poll({ name, cursor: null, arguments: { workspaceKey: "ssh:two" } }, ["ssh:one"], signal), /does not include/u);
  const { cursor } = await source.poll({ name, cursor: null }, ["ssh:one"], signal);
  const publish = (hub: MilestoneHub, key: string, id: string) => hub.publish(
    { workspacePath: "/same/path", workspaceIdentity: key },
    name,
    { id, projectId: "shared", taskId: "task", runId: id, occurredAt: new Date().toISOString(), child: false, outcome: "completed" },
  );
  publish(hostTwo, "ssh:two", "other-owner");
  publish(hostOne, "ssh:one", "replay");
  let closed = false;
  const stream = source.follow({ name, cursor, arguments: { workspaceKey: "ssh:one" } }, [], signal, () => { closed = true; })[Symbol.asyncIterator]();
  const replay = await stream.next();
  assert.equal(replay.done, false);
  assert.equal(replay.value.events[0]?.data.id, "replay");
  publish(hostOne, "ssh:one", "live");
  const live = await stream.next();
  assert.equal(live.done, false);
  assert.equal(live.value.events[0]?.data.id, "live");
  const waiting = stream.next();
  ownerOne.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(closed, true);
});

test("an events/stream read carrying heartbeatMs still opens the Host port (the strict port schema never sees it)", { timeout: 5000 }, async (t) => {
  const hub = new MilestoneHub();
  const owner = new AbortController();
  t.after(() => { owner.abort(); hub.close(); });
  const posted: unknown[] = [];
  const source = createRemoteMcpMilestoneSource(
    () => [{
      workspaceKeys: new Set(["ssh:one"]),
      host: {
        postMessage(raw: unknown, ports?: MessagePortMain[]) {
          posted.push(raw);
          serveMcpMilestonePort(ports![0]!, hub, milestonePortOpenSchema.parse(raw), owner.signal);
        },
      },
    }],
    cpuChannel,
  );
  const name = "task.run_settled";
  const stream = source.follow({ name, cursor: null, heartbeatMs: 1000 } as never, ["ssh:one"], new AbortController().signal)[Symbol.asyncIterator]();
  const first = await stream.next();
  assert.equal(first.done, false);
  assert.equal(JSON.stringify(posted).includes("heartbeatMs"), false);
  owner.abort();
});

test("window routes join local folders to their live web contents and refuse partial or remote scopes", { timeout: 5000 }, async (t) => {
  const local = "/same/path";
  const remote = "remote:ssh:build:22:tester:/same/path";
  const other = "/other/path";
  const windows = [{ id: 7, webContents: { id: 9 } }, { id: 9, webContents: { id: 7 } }];
  const folders = new Map<number, Set<string>>([[9, new Set([other])]]);
  const hub = new MilestoneHub();
  const owner = new AbortController();
  t.after(() => { owner.abort(); hub.close(); });
  const sent: string[][] = [];
  const host = {
    postMessage(raw: unknown, ports?: MessagePortMain[]) {
      const open = milestonePortOpenSchema.parse(raw);
      sent.push(open.workspaces);
      serveMcpMilestonePort(ports![0]!, hub, open, owner.signal);
    },
  };
  const hosts = new Map([[9, host]]);
  const source = createRemoteMcpMilestoneSource(() => windowMilestoneRoutes(windows, hosts, folders), cpuChannel);
  const read = { name: "task.run_settled", cursor: null } as const;
  const poll = (scope: string[], workspaceKey?: string) => source.poll({
    ...read, ...(workspaceKey ? { arguments: { workspaceKey } } : {}),
  }, scope, owner.signal);

  // The second window has folders but no live Host. The first is still restoring its local tabs.
  await assert.rejects(poll([local]), { code: -32026 });
  await assert.rejects(poll([other]), { code: -32026 });
  await poll([]);
  assert.deepEqual(sent, [[]]);
  folders.set(7, new Set([local, remote])); // Even a malformed local registration cannot claim an SSH identity.
  await assert.rejects(poll([remote]), { code: -32026 });
  await assert.rejects(poll([local, remote]), { code: -32026 });
  await assert.rejects(poll([], remote), { code: -32026 });
  await assert.rejects(poll([remote], local), { code: -32024 });
  await assert.rejects(poll([local], remote), { code: -32024 });
  const stream = source.follow(read, [local, remote], owner.signal)[Symbol.asyncIterator]();
  await assert.rejects(stream.next(), { code: -32026 });
  assert.deepEqual(sent, [[]]);

  hosts.set(7, { postMessage() { assert.fail("wrong window"); } });
  await assert.rejects(poll([local, other]), { code: -32026 });
  const { cursor } = await poll([local, other], local);
  for (const workspaceIdentity of [remote, undefined]) {
    assert.equal(hub.publish({ workspacePath: local, workspaceIdentity }, read.name, {
      id: "same", projectId: "shared", taskId: "task", runId: "run", child: false,
      occurredAt: new Date().toISOString(), outcome: workspaceIdentity ? "failed" : "completed",
    }), true);
  }
  const page = await source.poll({ ...read, cursor }, [local], owner.signal);
  assert.deepEqual(page.events.map((event) => "outcome" in event.data && event.data.outcome), ["completed"]);
  folders.get(9)!.add(local);
  await assert.rejects(poll([], local), { code: -32026 });
  assert.deepEqual(sent, [[], [local], [local]]);
});
