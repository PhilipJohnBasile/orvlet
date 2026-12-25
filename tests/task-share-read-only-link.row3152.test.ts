// Run with: pnpm exec tsx --test tests/task-share-read-only-link.row3152.test.ts
// specs/task-share-read-only-link-row3152.md: the controller and the real loopback listeners serve
// one read-only projection per capability, refuse a wrong Host/Origin/capability/attachment, keep
// concurrent tasks separate, and close access and every socket on revocation and shutdown.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import type {
  TaskShareReadRequest,
  TaskShareReadResult,
  TaskShareSnapshot,
} from "../packages/shared/src/index.ts";
import { TaskShareController } from "../packages/desktop/src/main/taskShare/taskShareController.ts";
import { TaskShareRelay } from "../packages/desktop/src/main/taskShare/taskShareRelay.ts";
import { startTaskShareListener } from "../packages/desktop/src/main/taskShare/taskShareServer.ts";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path,
        headers: { host: `127.0.0.1:${port}`, ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function post(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.on("error", reject);
    request.end("{}");
  });
}

const NOW = Date.parse("2026-11-06T12:00:00.000Z");

function snapshotOf(taskId: string, title: string, text: string): TaskShareSnapshot {
  return {
    taskId,
    title,
    takenAt: NOW,
    olderItemsOmitted: false,
    items: [
      { kind: "user", id: 1, text, at: NOW },
      { kind: "assistant", id: 2, text: `Answer for ${title}.`, streaming: false, at: NOW },
      { kind: "tool", id: 3, tool: "Read", subject: "notes.txt", status: "done", at: NOW },
    ],
    attachments: [{ id: "r1-0", fileName: "notes.txt", mime: "text/plain", bytes: 5 }],
  };
}

function createHarness() {
  const logs: string[] = [];
  const scopes = new Map<string, TaskShareSnapshot>();
  let relay: TaskShareRelay;
  const answer = (request: TaskShareReadRequest): TaskShareReadResult => {
    const snapshot = scopes.get(`${request.scope.workspace}\u0000${request.scope.taskId}`);
    if (!snapshot) return { requestId: request.requestId, outcome: "unavailable" };
    if (request.kind === "snapshot")
      return { requestId: request.requestId, outcome: "done", snapshot };
    const attachment = snapshot.attachments.find((item) => item.id === request.attachmentId);
    if (!attachment) return { requestId: request.requestId, outcome: "unavailable" };
    return {
      requestId: request.requestId,
      outcome: "done",
      bytesBase64: Buffer.from("hello").toString("base64"),
      mime: attachment.mime,
      fileName: attachment.fileName,
    };
  };
  relay = new TaskShareRelay({
    send: (windowId, request) => {
      setImmediate(() => relay.resolve(windowId, answer(request)));
      return true;
    },
  });
  const controller = new TaskShareController({
    relay,
    now: () => NOW,
    startListener: (listenerOptions) => startTaskShareListener(listenerOptions),
    logger: {
      info: (...args) => logs.push(args.map(String).join(" ")),
      warn: (...args) => logs.push(args.map(String).join(" ")),
    },
  });
  return { controller, logs, scopes };
}

test("row 3152: creates, serves, refuses, separates and revokes real loopback links", async () => {
  const { controller, logs, scopes } = createHarness();
  scopes.set(
    "/Users/me/a\u0000task-a",
    snapshotOf(
      "task-a",
      "Alpha <script>alert(1)</script>",
      "Hello <img src=x onerror=alert(2)> world",
    ),
  );
  scopes.set(
    "/Users/me/a\u0000task-a2",
    snapshotOf("task-a2", "Alpha two", "Same workspace other task"),
  );
  scopes.set(
    "remote:ssh:box:22:me:/Users/me/a\u0000task-r",
    snapshotOf("task-r", "Remote alpha", "Remote task text"),
  );
  scopes.set("/Users/me/b\u0000task-b", snapshotOf("task-b", "Beta", "Second task text"));
  try {
    const first = await controller.create(
      { workspace: "/Users/me/a", remote: false, taskId: "task-a", title: "Alpha" },
      1,
    );
    const second = await controller.create(
      { workspace: "/Users/me/a", remote: false, taskId: "task-a2", title: "Alpha two" },
      1,
    );
    const third = await controller.create(
      {
        workspace: "remote:ssh:box:22:me:/Users/me/a",
        remote: true,
        taskId: "task-r",
        title: "Remote alpha",
      },
      1,
    );
    const fourth = await controller.create(
      { workspace: "/Users/me/b", remote: false, taskId: "task-b", title: "Beta" },
      1,
    );
    assert.equal(first.shares.length, 1);
    assert.equal(second.shares.length, 2);
    assert.equal(third.shares.length, 3);
    assert.equal(fourth.shares.length, 4);
    const shareA = first.shares[0]!;
    const shareA2 = second.shares.find((share) => share.taskId === "task-a2")!;
    const shareRemote = third.shares.find((share) => share.taskId === "task-r")!;
    const shareB = fourth.shares.find((share) => share.taskId === "task-b")!;
    const urlA = new URL(shareA.url);
    const urlB = new URL(shareB.url);
    const portA = Number(urlA.port);
    const portB = Number(urlB.port);
    assert.notEqual(portA, portB);
    assert.match(urlA.pathname, /^\/s\/[A-Za-z0-9_-]{43}$/u);
    assert.equal(
      logs.some((line) => line.includes(urlA.pathname.slice(3))),
      false,
      "the capability is never logged",
    );

    const page = await get(portA, urlA.pathname);
    assert.equal(page.status, 200);
    assert.match(String(page.headers["content-security-policy"]), /sandbox allow-downloads allow-same-origin;/u);
    assert.match(String(page.headers["content-security-policy"]), /script-src 'none'/u);
    const html = page.body.toString("utf8");
    assert.match(html, /Alpha &lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
    assert.match(html, /Hello &lt;img src=x onerror=alert\(2\)&gt; world/u);
    assert.equal(html.includes("<script>alert(1)</script>"), false);
    assert.equal(html.toLowerCase().includes("approve"), false);
    assert.equal(html.toLowerCase().includes("approval"), false);
    assert.match(html, /notes\.txt/u);
    assert.match(html, /attachments\/r1-0/u);

    const data = await get(portA, `${urlA.pathname}/transcript.json`);
    assert.equal(data.status, 200);
    const parsed = JSON.parse(data.body.toString("utf8")) as TaskShareSnapshot;
    assert.equal(parsed.taskId, "task-a");
    assert.equal(parsed.items.length, 3);

    const attachment = await get(portA, `${urlA.pathname}/attachments/r1-0`);
    assert.equal(attachment.status, 200);
    assert.equal(attachment.body.toString("utf8"), "hello");
    assert.match(
      String(attachment.headers["content-disposition"]),
      /attachment; filename="notes\.txt"/u,
    );
    assert.match(String(attachment.headers["content-security-policy"]), /sandbox/u);

    // A dangerous attachment type is never served as markup: it is an octet-stream download.
    scopes
      .get("/Users/me/a\u0000task-a")!
      .attachments.push({ id: "r1-1", fileName: "evil.html", mime: "text/html", bytes: 5 });
    const dangerous = await get(portA, `${urlA.pathname}/attachments/r1-1`);
    assert.equal(dangerous.status, 200);
    assert.equal(dangerous.headers["content-type"], "application/octet-stream");
    assert.match(
      String(dangerous.headers["content-disposition"]),
      /attachment; filename="evil\.html"/u,
    );

    assert.equal(
      (await get(portB, `${urlB.pathname}/attachments/r1-0`)).status,
      200,
      "each share's own attachment stays available",
    );
    assert.equal((await get(portA, `${urlA.pathname}/attachments/r9-9`)).status, 404);

    assert.equal((await get(portA, urlA.pathname, { host: `evil.example:${portA}` })).status, 421);
    assert.equal((await get(portA, urlA.pathname, { origin: "http://evil.example" })).status, 403);
    assert.equal((await get(portA, urlA.pathname, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await get(portA, urlA.pathname, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 403);
    assert.equal((await get(portA, urlA.pathname, { origin: `http://127.0.0.1:${portA}` })).status, 200);
    assert.equal((await get(portA, `/s/${"A".repeat(43)}`)).status, 404);
    assert.equal((await get(portA, "/")).status, 404);
    assert.equal(await post(portA, urlA.pathname), 405);

    // Concurrent tasks never cross-read, including two tasks in the same workspace and the same
    // path under a different remote identity.
    const pageA2 = await get(Number(new URL(shareA2.url).port), new URL(shareA2.url).pathname);
    assert.equal(pageA2.status, 200);
    assert.match(pageA2.body.toString("utf8"), /Same workspace other task/u);
    assert.equal(pageA2.body.toString("utf8").includes("Hello"), false);
    const pageRemote = await get(
      Number(new URL(shareRemote.url).port),
      new URL(shareRemote.url).pathname,
    );
    assert.equal(pageRemote.status, 200);
    assert.match(pageRemote.body.toString("utf8"), /Remote task text/u);
    const pageB = await get(portB, urlB.pathname);
    assert.equal(pageB.status, 200);
    assert.match(pageB.body.toString("utf8"), /Second task text/u);
    assert.equal(pageB.body.toString("utf8").includes("Hello"), false);

    // Revoking A closes only A; B keeps working.
    await controller.revoke(shareA.id, 1);
    await assert.rejects(get(portA, urlA.pathname), /ECONNREFUSED|ECONNRESET|socket hang up/u);
    assert.equal((await get(portB, urlB.pathname)).status, 200);

    // The owner can stop a link from another of their windows (the task may have moved).
    const stopped = await controller.revoke(shareB.id, 999);
    assert.equal(stopped.shares.length, 2);
    await assert.rejects(get(portB, urlB.pathname), /ECONNREFUSED|ECONNRESET|socket hang up/u);

    // An unknown id changes nothing.
    assert.equal((await controller.revoke("not-a-share", 1)).shares.length, 2);

    // A closed window ends the links it still owns.
    await controller.forgetWindow(1);
    await assert.rejects(
      get(Number(new URL(shareA2.url).port), new URL(shareA2.url).pathname),
      /ECONNREFUSED|ECONNRESET|socket hang up/u,
    );
  } finally {
    await controller.shutdown();
  }
});

test("row 3152: shutdown closes every listener and its open sockets", async () => {
  const { controller, scopes } = createHarness();
  scopes.set("/Users/me/a\u0000task-a", snapshotOf("task-a", "Alpha", "Hello"));
  const state = await controller.create(
    { workspace: "/Users/me/a", remote: false, taskId: "task-a", title: "Alpha" },
    1,
  );
  const url = new URL(state.shares[0]!.url);
  assert.equal((await get(Number(url.port), url.pathname)).status, 200);
  await controller.shutdown();
  await assert.rejects(
    get(Number(url.port), url.pathname),
    /ECONNREFUSED|ECONNRESET|socket hang up/u,
  );
});

test("row 3152: creation refuses unreadable tasks before opening a listener", async () => {
  const { controller } = createHarness();
  try {
    await assert.rejects(controller.create(
      { workspace: "/Users/me/a", remote: false, taskId: "task-missing", title: "Missing" }, 1,
    ), /Open this task/u);
    assert.deepEqual(controller.state().shares, []);
  } finally {
    await controller.shutdown();
  }
});

test("row 3152: losing the task closes its capability listener", async () => {
  const { controller, scopes } = createHarness();
  scopes.set("/Users/me/a\u0000task-a", snapshotOf("task-a", "Alpha", "Hello"));
  try {
    const state = await controller.create(
      { workspace: "/Users/me/a", remote: false, taskId: "task-a", title: "Alpha" }, 1,
    );
    const url = new URL(state.shares[0]!.url);
    scopes.clear();
    await assert.rejects(get(Number(url.port), url.pathname), /ECONNREFUSED|ECONNRESET|socket hang up/u);
    assert.deepEqual(controller.state().shares, []);
  } finally {
    await controller.shutdown();
  }
});

test("row 3152: relay accepts synchronous owner answers and rejects foreign windows", async () => {
  let relay: TaskShareRelay;
  relay = new TaskShareRelay({ send: (windowId, request) => {
    relay.resolve(windowId + 1, { requestId: request.requestId, outcome: "failed" });
    relay.resolve(windowId, { requestId: request.requestId, outcome: "done" });
    return true;
  } });
  const result = await relay.request(1, {
    kind: "snapshot", requestId: "request", shareId: "share",
    scope: { workspace: "/tmp/task", remote: false, taskId: "task" },
  });
  assert.equal(result.outcome, "done");
  relay.shutdown();
});

test("row 3152: revoking while an HTTP snapshot is pending never serves its late data", async () => {
  let relay: TaskShareRelay;
  let pending: TaskShareReadRequest | undefined;
  let signalPending: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => { signalPending = resolve; });
  let hold = false;
  relay = new TaskShareRelay({ send: (windowId, request) => {
    if (hold) {
      pending = request;
      signalPending?.();
    } else {
      relay.resolve(windowId, { requestId: request.requestId, outcome: "done", snapshot: snapshotOf("task", "Title", "Late secret") });
    }
    return true;
  } });
  const controller = new TaskShareController({ relay, now: () => NOW,
    startListener: startTaskShareListener, logger: { info() {}, warn() {} } });
  try {
    const state = await controller.create({ workspace: "/tmp/a", remote: false, taskId: "task", title: "Title" }, 1);
    const share = state.shares[0]!;
    const url = new URL(share.url);
    hold = true;
    const read = get(Number(url.port), url.pathname);
    const refused = assert.rejects(read, /ECONNREFUSED|ECONNRESET|socket hang up/u);
    await entered;
    await controller.revoke(share.id, 1);
    relay.resolve(1, { requestId: pending!.requestId, outcome: "done", snapshot: snapshotOf("task", "Title", "Late secret") });
    await refused;
    assert.deepEqual(controller.state().shares, []);
  } finally { await controller.shutdown(); }
});

for (const operation of ["revoke", "window", "shutdown"] as const) {
  test(`row 3152: ${operation} invalidates A before unrelated creation B resolves`, async () => {
    let relay: TaskShareRelay;
    let held: TaskShareReadRequest | undefined;
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    relay = new TaskShareRelay({ send: (windowId, request) => {
      if (request.scope.taskId === "b") { held = request; signal(); }
      else relay.resolve(windowId, { requestId: request.requestId, outcome: "done", snapshot: snapshotOf("a", "A", "secret A") });
      return true;
    } });
    const controller = new TaskShareController({ relay, now: () => NOW, startListener: startTaskShareListener, logger: { info() {}, warn() {} } });
    let creation: Promise<unknown> | undefined;
    let stopping: Promise<unknown> | undefined;
    try {
      const share = (await controller.create({ workspace: "/tmp/a", remote: false, taskId: "a", title: "A" }, 1)).shares[0]!;
      const url = new URL(share.url);
      creation = controller.create({ workspace: "/tmp/b", remote: false, taskId: "b", title: "B" }, 2).catch(() => null);
      await entered;
      stopping = operation === "revoke" ? controller.revoke(share.id, 1) : operation === "window" ? controller.forgetWindow(1) : controller.shutdown();
      assert.equal(controller.state().shares.some((s) => s.id === share.id), false, "admission removes A before B answers");
      const status = await get(Number(url.port), url.pathname).then((reply) => reply.status, () => 0);
      assert.notEqual(status, 200, "a real request cannot read A while B is pending");
      relay.resolve(2, { requestId: held!.requestId, outcome: "done", snapshot: snapshotOf("b", "B", "secret B") });
      await creation; await stopping;
      if (operation === "shutdown") assert.deepEqual(controller.state().shares, [], "late B never publishes after shutdown");
    } finally {
      if (held) relay.resolve(2, { requestId: held.requestId, outcome: "done", snapshot: snapshotOf("b", "B", "secret B") });
      await creation; await stopping; await controller.shutdown();
    }
  });
}

for (const operation of ["window", "shutdown"] as const) {
  test(`row 3152: ${operation} during listener startup closes late listener without publishing`, async () => {
    let relay: TaskShareRelay;
    relay = new TaskShareRelay({ send: (windowId, request) => { relay.resolve(windowId, { requestId: request.requestId, outcome: "done", snapshot: snapshotOf("a", "A", "secret") }); return true; } });
    let signal!: () => void; let release!: () => void;
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let port = 0;
    const controller = new TaskShareController({ relay, now: () => NOW,
      startListener: async (options) => { const listener = await startTaskShareListener(options); port = listener.port; signal(); await gate; return listener; },
      logger: { info() {}, warn() {} } });
    const creation = controller.create({ workspace: "/tmp/a", remote: false, taskId: "a", title: "A" }, 1).then(() => "published", () => "refused");
    await entered;
    const stopping = operation === "window" ? controller.forgetWindow(1) : controller.shutdown();
    release();
    assert.equal(await creation, "refused"); await stopping;
    assert.deepEqual(controller.state().shares, []);
    await assert.rejects(get(port, "/"), /ECONNREFUSED|ECONNRESET|socket hang up/u);
    await controller.shutdown();
  });
}
