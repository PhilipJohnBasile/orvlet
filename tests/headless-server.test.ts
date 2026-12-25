// Run with: pnpm exec tsx --test tests/headless-server.test.ts (needs the built CLI bundle).
// specs/headless-server.md: the real `orvlet serve` from the CLI bundle with real `orvlet acp`
// children, a scripted model on 127.0.0.1 and an isolated HOME. Nothing reaches the network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  rawRequest,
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
  home = await createTestHome(model.port);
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

async function addDevice(role: string, name: string): Promise<string> {
  const result = await runCli(["serve", "devices", "add", "--name", name, "--role", role], { env: home.env, cwd: home.workspace });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim().split("\n").at(-1)!;
}

test("health, OpenAPI and the dashboard need no token; the dashboard has a strict CSP", { skip }, async () => {
  const health = await rawRequest(`${serve.url}/v1/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  const openapi = await rawRequest(`${serve.url}/v1/openapi.json`);
  assert.equal(openapi.body.openapi, "3.1.0");
  assert.ok(openapi.body.paths["/v1/agents/{agentId}/run"]);
  const page = await rawRequest(`${serve.url}/`);
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'; script-src 'self'/u);
  assert.equal(page.headers["access-control-allow-origin"], undefined);
  assert.doesNotMatch(String(page.body), /orvs1\.[A-Za-z0-9_-]{16,}\./u, "the page holds no token");
});

test("Host and Origin are checked before anything else, and every API route needs a token", { skip }, async () => {
  const rebinding = await rawRequest(`${serve.url}/v1/health`, { headers: { host: `attacker.example:${serve.port}` } });
  assert.equal(rebinding.status, 403);
  const crossSite = await rawRequest(`${serve.url}/v1/runs`, { headers: { origin: "https://attacker.example", authorization: `Bearer ${owner}` } });
  assert.equal(crossSite.status, 403);
  const sameOrigin = await rawRequest(`${serve.url}/v1/runs`, { headers: { origin: serve.url, authorization: `Bearer ${owner}` } });
  assert.equal(sameOrigin.status, 200);
  assert.equal((await rawRequest(`${serve.url}/v1/runs`)).status, 401);
  assert.equal((await api(serve, "orvs1.AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", "GET", "/v1/runs")).status, 401);
  const stored = await readFile(join(home.home, ".orvlet", "cli", "serve", "devices.json"), "utf8");
  assert.ok(!stored.includes(owner.split(".")[2]!), "only a hash of the secret is stored");
});

test("a run asks for approval through the API, runs the tool after allow once, and takes queued messages", { skip, timeout: 180_000 }, async () => {
  const target = join(home.workspace, "from-serve.txt");
  model.script.push(
    { toolCall: { id: "call_write", name: "Write", arguments: { file_path: target, content: "written through serve\n" } } },
    { text: ["Wrote the file."] },
  );
  const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Write the file", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  const grant = started.body.grant as string;
  assert.match(grant, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);

  const requested = await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "approval_requested"), 90_000, "approval");
  assert.ok(!existsSync(target), "nothing ran before the approval");
  const allowOnce = (requested.data.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "allow_once")!;
  assert.ok(!(requested.data.options as Array<{ name: string }>).some((option) => /full access/iu.test(option.name)), "Full access is never offered");
  const answered = await api(serve, owner, "POST", `/v1/runs/${runId}/approvals/${requested.data.approvalId}`, { optionId: allowOnce.optionId }, grant);
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "turn_end"), 90_000, "first turn");
  assert.equal(await readFile(target, "utf8"), "written through serve\n");
  const text = (await runEvents(serve, owner, runId)).filter((event) => event.type === "agent_message_chunk").map((event) => event.data.text).join("");
  assert.match(text, /Wrote the file\./u);

  model.script.push({ text: ["Second answer."] });
  const queued = await api(serve, owner, "POST", `/v1/runs/${runId}/messages`, { text: "And now?" }, grant);
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await waitFor(async () => (await runEvents(serve, owner, runId)).filter((event) => event.type === "turn_end").length === 2 || undefined, 90_000, "second turn");
  const run = (await api(serve, owner, "GET", `/v1/runs/${runId}`)).body.run;
  assert.equal(run.status, "idle");
  assert.ok(run.sessionId, "the ACP session id is reported");

  // SSE replays and streams the same events.
  const controller = new AbortController();
  const response = await fetch(`${serve.url}/v1/runs/${runId}/events`, { headers: { authorization: `Bearer ${owner}`, accept: "text/event-stream" }, signal: controller.signal });
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = response.body!.getReader();
  let streamed = "";
  while (!streamed.includes("event: turn_end")) streamed += new TextDecoder().decode((await reader.read()).value);
  controller.abort();

  const closed = await api(serve, owner, "DELETE", `/v1/runs/${runId}`, undefined, grant);
  assert.equal(closed.body.run.status, "closed");
});

test("roles and signed grants: view cannot start, grants are bound to one device and one run", { skip, timeout: 180_000 }, async () => {
  const viewer = await addDevice("view", "viewer");
  const starter = await addDevice("start", "starter");
  assert.equal((await api(serve, viewer, "GET", "/v1/runs")).status, 200);
  const refused = await api(serve, viewer, "POST", "/v1/agents/default/run", { prompt: "hi", cwd: home.workspace });
  assert.equal(refused.status, 403);

  model.script.push({ text: ["Starter run."] });
  const started = await api(serve, starter, "POST", "/v1/agents/default/run", { prompt: "hi", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  const grant = started.body.grant as string;
  await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "turn_end"), 90_000, "starter turn");

  // The owner (admin) cannot use the starter's grant, and a starter cannot mint grants.
  const stolen = await api(serve, owner, "POST", `/v1/runs/${runId}/messages`, { text: "x" }, grant);
  assert.equal(stolen.status, 403);
  assert.match(stolen.body.error.message, /another device/u);
  assert.equal((await api(serve, starter, "POST", `/v1/runs/${runId}/messages`, { text: "x" })).status, 403);
  const forged = `${grant.split(".")[0]}.${"A".repeat(43)}`;
  assert.equal((await api(serve, starter, "POST", `/v1/runs/${runId}/cancel`, {}, forged)).status, 403);
  assert.equal((await api(serve, starter, "POST", `/v1/runs/${runId}/grant`)).status, 403);
  const adminGrant = (await api(serve, owner, "POST", `/v1/runs/${runId}/grant`)).body.grant as string;
  const events = await runEvents(serve, owner, runId);
  assert.ok(events.some((event) => event.type === "grant_issued" && event.data.byAdmin === true), "an admin grant is recorded in the run");

  // Revoking the starter voids its token and its grants.
  const revoked = await runCli(["serve", "devices", "revoke", "starter"], { env: home.env, cwd: home.workspace });
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal((await api(serve, starter, "GET", "/v1/runs")).status, 401);
  const closed = await api(serve, owner, "DELETE", `/v1/runs/${runId}`, undefined, adminGrant);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
});

test("the Reviewer agent hides editing tools; folders outside the workspaces are refused", { skip, timeout: 120_000 }, async () => {
  model.script.push({ text: ["Reviewed."] });
  const before = model.turnRequests.length;
  const started = await api(serve, owner, "POST", "/v1/agents/reviewer/run", { prompt: "Review", cwd: home.workspace, mode: "plan" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await waitFor(() => (model.turnRequests.length > before ? true : undefined), 90_000, "reviewer turn");
  const tools = ((model.turnRequests.at(-1)!.tools ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.ok(tools.includes("Read") && !tools.includes("Write"), tools.join(","));
  await api(serve, owner, "DELETE", `/v1/runs/${started.body.run.id}`, undefined, started.body.grant);

  const outside = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "hi", cwd: home.home });
  assert.equal(outside.status, 403);
  const unknown = await api(serve, owner, "POST", "/v1/agents/not-an-agent/run", { prompt: "hi" });
  assert.equal(unknown.status, 400);
  const agents = await api(serve, owner, "GET", "/v1/agents");
  assert.deepEqual(agents.body.agents.slice(0, 4).map((agent: { id: string }) => agent.id), ["default", "reviewer", "planner", "orchestrator"]);
});

test("cancel ends a running turn; stopping the server removes its runtime files", { skip, timeout: 120_000 }, async () => {
  model.script.push({ stall: true });
  const requestsBefore = model.turnRequests.length;
  const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Take long", cwd: home.workspace });
  const runId = started.body.run.id as string;
  // The model request is in flight and the model server never finishes it.
  await waitFor(() => (model.turnRequests.length > requestsBefore ? true : undefined), 60_000, "model request");
  const cancelled = await api(serve, owner, "POST", `/v1/runs/${runId}/cancel`, {}, started.body.grant);
  assert.equal(cancelled.status, 200);
  const end = await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "turn_end"), 60_000, "cancelled turn");
  assert.equal(end.data.stopReason, "cancelled");

  const stateDir = join(home.home, ".orvlet", "cli", "serve");
  const info = JSON.parse(await readFile(join(stateDir, "server.json"), "utf8")) as { socket: string; url: string };
  assert.equal(info.url, serve.url);
  assert.ok(existsSync(info.socket), "the socket exists while the server runs");
  const code = await serve.stop();
  assert.equal(code, 0, serve.output());
  assert.ok(!existsSync(join(stateDir, "server.json")), "server.json is removed");
  assert.ok(!existsSync(info.socket), "the socket is removed");
});
