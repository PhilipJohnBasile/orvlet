// Row 951 qualification: one local `orvlet serve` daemon owns sessions started by distinct
// authenticated clients. This does not claim Desktop windows share their Local Host sessions.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  runCli,
  runEvents,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

let model: FakeModel;
let home: TestHome;
let serve: RunningServe;
let owner: string;

before(async () => {
  if (!cliBundleAvailable) return;
  // The runtime also sends a tool-offering "memory extraction" request after a turn, concurrently
  // with this test's follow-ups; answer it by content so it never shifts a scripted follow-up.
  model = await startFakeModel([], {
    respond: (body) => {
      const last = (body.messages as Array<{ role: string; content: unknown }> | undefined)?.at(-1);
      return JSON.stringify(last?.content ?? "").includes("memory extraction subagent")
        ? { text: ["No memory changes."] }
        : undefined;
    },
  });
  home = await createTestHome(model.port, "orvlet-serve-row-951-");
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
});

after(async () => {
  if (!cliBundleAvailable) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

const skip = !cliBundleAvailable;

async function addStartClient(name: string): Promise<string> {
  const result = await runCli(
    ["serve", "devices", "add", "--name", name, "--role", "start"],
    { env: home.env, cwd: home.workspace },
  );
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim().split("\n").at(-1)!;
}

test(
  "one serve daemon keeps independent ACP sessions visible to their authenticated clients",
  { skip, timeout: 180_000 },
  async () => {
    const firstClient = await addStartClient("client-one");
    const secondClient = await addStartClient("client-two");
    model.script.push({ text: ["First client's session."] }, { text: ["Second client's session."] });

    const firstStart = await api(serve, firstClient, "POST", "/v1/agents/default/run", {
      prompt: "Start client one's session",
      cwd: home.workspace,
    });
    const secondStart = await api(serve, secondClient, "POST", "/v1/agents/default/run", {
      prompt: "Start client two's session",
      cwd: home.workspace,
    });
    assert.equal(firstStart.status, 201, JSON.stringify(firstStart.body));
    assert.equal(secondStart.status, 201, JSON.stringify(secondStart.body));

    const firstRun = firstStart.body.run as { id: string; owner: { name: string }; sessionId?: string };
    const secondRun = secondStart.body.run as { id: string; owner: { name: string }; sessionId?: string };
    const firstGrant = firstStart.body.grant as string;
    const secondGrant = secondStart.body.grant as string;
    assert.notEqual(firstRun.id, secondRun.id);
    assert.equal(firstRun.owner.name, "client-one");
    assert.equal(secondRun.owner.name, "client-two");

    await waitFor(
      async () => (await runEvents(serve, owner, firstRun.id)).find((event) => event.type === "turn_end"),
      90_000,
      "first client session",
    );
    await waitFor(
      async () => (await runEvents(serve, owner, secondRun.id)).find((event) => event.type === "turn_end"),
      90_000,
      "second client session",
    );

    const [firstView, secondView] = await Promise.all([
      api(serve, firstClient, "GET", "/v1/runs"),
      api(serve, secondClient, "GET", "/v1/runs"),
    ]);
    for (const response of [firstView, secondView]) {
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.deepEqual(
        new Set((response.body.runs as Array<{ id: string }>).map((run) => run.id)),
        new Set([firstRun.id, secondRun.id]),
      );
    }

    const [firstDetails, secondDetails] = await Promise.all([
      api(serve, firstClient, "GET", `/v1/runs/${firstRun.id}`),
      api(serve, secondClient, "GET", `/v1/runs/${secondRun.id}`),
    ]);
    const firstSessionId = (firstDetails.body.run as { sessionId?: string }).sessionId;
    const secondSessionId = (secondDetails.body.run as { sessionId?: string }).sessionId;
    assert.ok(firstSessionId);
    assert.ok(secondSessionId);
    assert.notEqual(firstSessionId, secondSessionId);

    const crossClientControl = await api(
      serve,
      secondClient,
      "POST",
      `/v1/runs/${firstRun.id}/messages`,
      { text: "use the other client's grant" },
      firstGrant,
    );
    assert.equal(crossClientControl.status, 403);

    model.script.push({ text: ["First session continued."] }, { text: ["Second session continued."] });
    const [firstMessage, secondMessage] = await Promise.all([
      api(serve, firstClient, "POST", `/v1/runs/${firstRun.id}/messages`, { text: "continue one" }, firstGrant),
      api(serve, secondClient, "POST", `/v1/runs/${secondRun.id}/messages`, { text: "continue two" }, secondGrant),
    ]);
    assert.equal(firstMessage.status, 202, JSON.stringify(firstMessage.body));
    assert.equal(secondMessage.status, 202, JSON.stringify(secondMessage.body));

    await waitFor(
      async () =>
        (await runEvents(serve, owner, firstRun.id)).filter((event) => event.type === "turn_end").length === 2 ||
        undefined,
      90_000,
      "first client follow-up",
    );
    await waitFor(
      async () =>
        (await runEvents(serve, owner, secondRun.id)).filter((event) => event.type === "turn_end").length === 2 ||
        undefined,
      90_000,
      "second client follow-up",
    );

    const [firstClosed, secondClosed] = await Promise.all([
      api(serve, firstClient, "DELETE", `/v1/runs/${firstRun.id}`, undefined, firstGrant),
      api(serve, secondClient, "DELETE", `/v1/runs/${secondRun.id}`, undefined, secondGrant),
    ]);
    assert.equal(firstClosed.status, 200, JSON.stringify(firstClosed.body));
    assert.equal(secondClosed.status, 200, JSON.stringify(secondClosed.body));
  },
);
