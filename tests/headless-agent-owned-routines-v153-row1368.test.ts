// Run with: pnpm exec tsx --test tests/headless-agent-owned-routines-v153-row1368.test.ts
// Requires the current built CLI bundle; all provider traffic stays on the isolated loopback fixture.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  providerConfig,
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
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-agent-routines-1368-");
  // The fixture provider is on 127.0.0.1, so Auto prompt size resolves to Compact, which never offers
  // the scheduling tools (specs/provider-neutral-models.md, "Prompt size"). Choose Full for it.
  const fixture = providerConfig(model.port);
  const modelConfigRules = {
    ...fixture.config.modelConfigRules,
    providerModelRules: [
      { providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full" } } },
    ],
  };
  await writeFile(
    join(home.home, ".orvlet", "v2", "provider_config.json"),
    JSON.stringify({ ...fixture, config: { ...fixture.config, modelConfigRules } }),
  );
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

test("CronCreate needs a signed run grant, admits once, and ticks as a runner routine", { skip, timeout: 180_000 }, async () => {
  model.script.push(
    {
      toolCall: {
        id: "call_create_runner_routine",
        name: "CronCreate",
        arguments: {
          cron: "* * * * *",
          prompt: "Review this repository and report one concrete risk.",
          title: "Every minute repository review",
          recurring: true,
        },
      },
    },
    { text: ["The approved runner routine is ready."] },
    { text: ["One concrete repository risk is reported."] },
  );

  const started = await api(serve, owner, "POST", "/v1/agents/default/run", {
    prompt: "Schedule a repository review every minute.",
    cwd: home.workspace,
    mode: "build",
  });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  const grant = started.body.grant as string;
  const approval = await waitFor(async () =>
    (await runEvents(serve, owner, runId)).find((event) => event.type === "approval_requested"),
    90_000,
    "CronCreate approval",
  );
  const approvalId = approval.data.approvalId as string;
  const allowOnce = (approval.data.options as Array<{ optionId: string; kind: string }>).find(
    (option) => option.kind === "allow_once",
  );
  assert.ok(allowOnce, JSON.stringify(approval.data.options));

  const routineFile = join(home.home, ".orvlet", "routines", "routines.json");
  const denied = await api(
    serve,
    owner,
    "POST",
    `/v1/runs/${runId}/approvals/${approvalId}`,
    { optionId: allowOnce.optionId },
  );
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(await readFile(routineFile, "utf8").catch(() => undefined), undefined);

  const approved = await api(
    serve,
    owner,
    "POST",
    `/v1/runs/${runId}/approvals/${approvalId}`,
    { optionId: allowOnce.optionId },
    grant,
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  await waitFor(
    async () => (await runEvents(serve, owner, runId)).find((event) => event.type === "turn_end"),
    90_000,
    "CronCreate turn completion",
  );

  const persisted = JSON.parse(await readFile(routineFile, "utf8")) as {
    version: number;
    routines: Array<{
      id: string;
      cwd: string;
      cron: string;
      mode: string;
      selectedModel?: string;
      createRequestKey?: string;
      createdAt: string;
    }>;
  };
  assert.equal(persisted.version, 1);
  assert.equal(persisted.routines.length, 1);
  const routine = persisted.routines[0]!;
  assert.equal(routine.cwd, home.workspace);
  assert.equal(routine.cron, "* * * * *");
  assert.equal(routine.mode, "build");
  assert.equal(routine.selectedModel, "fixture/fixture-model");
  assert.match(routine.createRequestKey ?? "", /^[0-9a-f]{64}$/u);

  const tickAt = new Date(Date.parse(routine.createdAt) + 60_000).toISOString();
  const tick = await runCli(["routines", "tick", "--now", tickAt], { env: home.env, cwd: home.workspace });
  assert.equal(tick.code, 0, tick.stderr);
  const recordsRoot = join(home.home, ".orvlet", "routines", "runs", routine.id);
  const completed = await waitFor(async () => {
    const folders = await readdir(recordsRoot).catch(() => []);
    const records = await Promise.all(
      folders
        .filter((folder) => folder.startsWith("run-"))
        .map(async (folder) =>
          JSON.parse(await readFile(join(recordsRoot, folder, "record.json"), "utf8").catch(() => "{}"))
            .status as string | undefined,
        ),
    );
    const statuses = records.filter((status): status is string => Boolean(status));
    return statuses.includes("succeeded")
      ? statuses
      : statuses.some((status) => status !== "running")
        ? statuses
        : undefined;
  }, 120_000, "runner scheduled execution");
  assert.ok(completed.includes("succeeded"), JSON.stringify(completed));

  await serve.stop();
  const serveDir = join(home.home, ".orvlet", "cli", "serve");
  await mkdir(serveDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(serveDir, "serve.json"),
    JSON.stringify({
      version: 1,
      sidecars: [],
      routines: [
        {
          name: "guarded",
          schedule: { everyMinutes: 1 },
          agent: "default",
          cwd: home.workspace,
          prompt: "This configured routine must not receive schedule-management tools.",
          mode: "plan",
        },
      ],
    }),
  );
  model.script.push({ text: ["The configured routine completed without schedule tools."] });
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  const guardedTurn = await waitFor(() =>
    model.turnRequests.find((request) => JSON.stringify(request.messages).includes("must not receive schedule-management tools")),
  120_000, "configured serve routine model turn");
  const offeredTools = (guardedTurn.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.ok(!offeredTools.some((name) => name.startsWith("Cron")), offeredTools.join(", "));
});
