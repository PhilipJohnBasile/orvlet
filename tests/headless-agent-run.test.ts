// Run with: pnpm exec tsx --test tests/headless-agent-run.test.ts (needs the built CLI bundle).
// specs/headless-server.md: `orvlet agent run` (prompt and YAML workflow spec, deny by default,
// environment profiles) and `orvlet attach` against a running `orvlet serve`, all with the real CLI
// bundle, a scripted model on 127.0.0.1 and an isolated HOME.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
  type TestHome,
} from "./support/headlessServer.ts";

let model: FakeModel;
let home: TestHome;
const skip = !cliBundleAvailable;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-agent-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

const toolNames = (body: Record<string, unknown>) =>
  ((body.tools ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);

test("agent run answers a prompt and exits 0", { skip, timeout: 120_000 }, async () => {
  model.script.push({ text: ["Hello ", "from the run."] });
  const result = await runCli(["agent", "run", "--prompt", "Say hello", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Hello from the run\./u);
});

test("approvals are denied by default: the tool does not run", { skip, timeout: 120_000 }, async () => {
  const target = join(home.workspace, "denied.txt");
  model.script.push(
    { toolCall: { id: "call_denied", name: "Write", arguments: { file_path: target, content: "no\n" } } },
    { text: ["It was denied."] },
  );
  const result = await runCli(["agent", "run", "--prompt", "Write it", "--json"], { env: home.env, cwd: home.workspace });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(!existsSync(target), "nothing ran without an approval");
  const lines = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(lines.some((line) => line.type === "approval_requested"));
  assert.ok(lines.some((line) => line.type === "session" && line.cwd === home.workspace));
  assert.equal(lines.at(-1)?.type, "turn_end");
});

test("a YAML workflow spec runs its steps in one session with its agent and mode", { skip, timeout: 120_000 }, async () => {
  const spec = join(home.home, "triage.yaml");
  await writeFile(
    spec,
    ["version: 1", "name: triage", "cwd: project", "agent: reviewer", "mode: plan", "steps:", "  - prompt: First step of the spec", "  - prompt: Second step of the spec", ""].join("\n"),
  );
  model.script.push({ text: ["One."] }, { text: ["Two."] });
  const before = model.turnRequests.length;
  const result = await runCli(["agent", "run", "--spec", spec], { env: home.env, cwd: home.home });
  assert.equal(result.code, 0, result.stderr);
  const requests = model.turnRequests.slice(before);
  assert.ok(requests.length >= 2, String(requests.length));
  assert.match(JSON.stringify(requests.at(-1)!.messages), /First step of the spec[\s\S]*Second step of the spec/u, "both steps are in one session");
  assert.ok(!toolNames(requests[0]!).includes("Write"), "the Reviewer profile applies");

  await writeFile(spec, "version: 1\nsteps: []\n");
  const invalid = await runCli(["agent", "run", "--spec", spec], { env: home.env, cwd: home.home });
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /steps/u);
});

test("an environment profile runs its setup script with its variables and applies its permission profile", { skip, timeout: 120_000 }, async () => {
  const setup = join(home.home, "setup.sh");
  await writeFile(setup, 'printf "%s" "$GREETING" > setup-ran.txt\necho prepared\n');
  const added = await runCli(["environment", "add", "ci", "--setup-file", setup, "--env", "GREETING=hello-env", "--permission-profile", "read-only"], {
    env: home.env,
    cwd: home.home,
  });
  assert.equal(added.code, 0, added.stderr);
  const reserved = await runCli(["environment", "add", "bad", "--env", "ORVLET_X=1"], { env: home.env, cwd: home.home });
  assert.equal(reserved.code, 1);
  model.script.push({ text: ["Ready."] });
  const result = await runCli(["agent", "run", "--environment", "ci", "--prompt", "Go", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(join(home.workspace, "setup-ran.txt"), "utf8"), "hello-env");
  assert.match(result.stderr, /prepared/u);

  await writeFile(setup, "exit 7\n");
  await runCli(["environment", "add", "broken", "--setup-file", setup], { env: home.env, cwd: home.home });
  const broken = await runCli(["agent", "run", "--environment", "broken", "--prompt", "Go", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /exited with 7/u);
});

test("orvlet attach starts a run, follows it, and answers an approval with /deny", { skip, timeout: 180_000 }, async () => {
  const serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  try {
    model.script.push({ text: ["Attached answer."] });
    const started = await runCli(["attach", "--new", "--cwd", home.workspace, "Hello attach"], { env: home.env, cwd: home.workspace });
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /Attached answer\./u);
    assert.match(started.stdout, /turn ended: end_turn/u);

    const owner = await ownerToken(home.home);
    const target = join(home.workspace, "attach-denied.txt");
    model.script.push(
      { toolCall: { id: "call_attach", name: "Write", arguments: { file_path: target, content: "x\n" } } },
      { text: ["Denied, fine."] },
    );
    const run = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Write through attach", cwd: home.workspace });
    const runId = run.body.run.id as string;
    await waitFor(async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "approval_requested"), 90_000, "approval");
    const attached = await runCli(["attach", runId], { env: home.env, cwd: home.workspace, input: "/deny\n" });
    assert.equal(attached.code, 0, attached.stderr);
    assert.match(attached.stdout, /\[approval /u);
    assert.match(attached.stdout, /Denied, fine\./u);
    assert.ok(!existsSync(target));
    const listed = await runCli(["attach"], { env: home.env, cwd: home.workspace });
    assert.match(listed.stdout, new RegExp(runId, "u"));
  } finally {
    await serve.stop();
  }
});
