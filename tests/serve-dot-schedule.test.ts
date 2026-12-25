// Run with: pnpm exec tsx --test tests/serve-dot-schedule.test.ts
// specs/headless-server.md, "The dot on an always-on host": the dot's own research schedule on
// `orvlet serve` (state file, interval, Pause and the other holds, no overlap, one catch-up run, the
// stale-run re-read, failures) and the agent permission of linked users. The real server, ACP
// children and a scripted model are exercised in tests/headless-server-dot.test.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDotResearchPrompt, serializeDotSettings, type DotSettings } from "../packages/shared/src/dots.ts";
import {
  DotResearchSchedule,
  serveDotResearchWorkspace,
  serveDotSettingsPath,
} from "../apps/orvlet-cli/packages/cli/src/serve/dot-research-schedule.ts";
import { dotAgentAllowed, requireRunStart, type AccessGrant } from "../apps/orvlet-cli/packages/cli/src/serve/access-policy.ts";
import { agentProfileId, serveConfigSchema } from "../apps/orvlet-cli/packages/cli/src/serve/config-files.ts";

const HOUR = 3_600_000;

function dot(overrides: Partial<DotSettings> = {}, research: Partial<DotSettings["research"]> = {}): DotSettings {
  return {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "",
    goals: [{ id: "g1", text: "Keep the release notes current." }],
    preferences: [],
    paused: false,
    research: { enabled: true, intervalHours: 1, allowWeb: false, ...research },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface Harness {
  home: string;
  env: NodeJS.ProcessEnv;
  stateFile: string;
  started: Array<{ input: Record<string, unknown>; owner: { name: string }; options: Record<string, unknown> }>;
  logs: string[];
  now: number;
  busy: boolean;
  failStart: boolean;
  beforeSecondRead?: () => void;
  schedule: DotResearchSchedule;
  writeDot(settings: DotSettings | string | null): Promise<void>;
  cleanup(): Promise<void>;
}

async function harness(enabled = true): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-dot-schedule-"));
  await mkdir(join(home, ".orvlet", "cli", "serve"), { recursive: true });
  const env = { HOME: home, ORVLET_DATA_BASE_DIR: home };
  const h = {
    home,
    env,
    stateFile: join(home, ".orvlet", "cli", "serve", "dot-research.json"),
    started: [],
    logs: [],
    now: 1_000_000_000_000,
    busy: false,
    failStart: false,
  } as unknown as Harness;
  const runs = {
    ownerBusy: () => {
      // Runs between the first and the second read of the dot file (the stale-run re-read).
      const hook = h.beforeSecondRead;
      h.beforeSecondRead = undefined;
      hook?.();
      return h.busy;
    },
    start: async (input: Record<string, unknown>, owner: { name: string }, _authorize: unknown, options: Record<string, unknown>) => {
      if (h.failStart) throw new Error("At most 4 runs can be open at once.");
      h.started.push({ input, owner, options });
      return { id: `run-${h.started.length}` };
    },
  };
  const auth = { addEphemeralDevice: () => ({ deviceId: "dot-device", token: "t" }), removeEphemeralDevice: () => undefined };
  h.schedule = new DotResearchSchedule({
    enabled,
    env,
    auth: auth as never,
    runs: runs as never,
    log: (line) => h.logs.push(line),
    stateFile: h.stateFile,
    now: () => h.now,
    checkMs: 3_600_000,
  });
  h.writeDot = async (settings) => {
    if (settings === null) {
      await rm(serveDotSettingsPath(env), { force: true });
      return;
    }
    await writeFile(serveDotSettingsPath(env), typeof settings === "string" ? settings : serializeDotSettings(settings));
  };
  h.cleanup = async () => {
    h.schedule.stop();
    await rm(home, { recursive: true, force: true });
  };
  return h;
}

async function state(h: Harness): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(h.stateFile, "utf8"));
}

test("off unless serve.json turns it on: nothing is read, scheduled or started", async () => {
  const h = await harness(false);
  try {
    await h.writeDot(dot());
    h.schedule.start();
    await h.schedule.check();
    assert.deepEqual(h.schedule.status(), { onThisServer: false });
    assert.equal(h.started.length, 0);
    await assert.rejects(stat(h.stateFile), "no state file is written");
    assert.deepEqual(serveConfigSchema.parse({ version: 1 }).dot, { research: false }, "the default is off");
  } finally {
    await h.cleanup();
  }
});

test("the first run is one interval after research was found on; it is a read-only dot-research run in the research workspace", async () => {
  const h = await harness();
  try {
    await h.writeDot(dot());
    h.schedule.start();
    await h.schedule.check();
    assert.equal(h.started.length, 0, "not due at once");
    assert.deepEqual(await state(h), { version: 1, anchorAt: h.now });
    assert.equal(h.schedule.status().nextRunAt, h.now + HOUR);

    h.now += HOUR - 1;
    await h.schedule.check();
    assert.equal(h.started.length, 0, "one millisecond early");

    h.now += 1;
    await h.schedule.check();
    assert.equal(h.started.length, 1);
    const [run] = h.started;
    const workspace = serveDotResearchWorkspace(h.env);
    assert.deepEqual(run!.input, {
      agentId: "dot-research",
      prompt: buildDotResearchPrompt(dot()),
      cwd: workspace,
      mode: "build",
    });
    assert.equal(run!.owner.name, "dot:research");
    assert.deepEqual(run!.options, { internalWorkspace: workspace }, "only the research workspace is let through");
    assert.equal(workspace, join(h.home, ".orvlet", "dot", "research"));
    assert.equal(((await stat(workspace)).mode & 0o777), 0o700, "the workspace is created private");
    const saved = await state(h);
    assert.equal(saved.lastRunAt, h.now);
    assert.equal(saved.lastRunId, "run-1");
    assert.equal(h.schedule.status().nextRunAt, h.now + HOUR);
    assert.match(h.logs.join("\n"), /Bot research started run run-1\./u);
  } finally {
    await h.cleanup();
  }
});

test("Pause, research off, the dot off, a missing or unreadable dot file hold research", async () => {
  const cases: Array<[DotSettings | string | null, RegExp]> = [
    [dot({ paused: true }), /Your bot is paused\./u],
    [dot({}, { enabled: false }), /Proactive research is turned off\./u],
    [dot({ enabled: false }), /Your bot is turned off\./u],
    [null, /Your bot is not set up/u],
    ["{ not json", /Your bot's settings could not be read\./u],
  ];
  for (const [settings, reason] of cases) {
    const h = await harness();
    try {
      await writeFile(h.stateFile, JSON.stringify({ version: 1, anchorAt: h.now - 10 * HOUR }));
      await h.writeDot(settings);
      h.schedule.start();
      await h.schedule.check();
      await h.schedule.check();
      assert.equal(h.started.length, 0, String(reason));
      assert.match(h.schedule.status().heldReason ?? "", reason);
      assert.equal(h.logs.filter((line) => /held/u.test(line)).length, 1, "a hold is logged once per change");
      // Lifting the hold runs the overdue research at the next check.
      await h.writeDot(dot());
      await h.schedule.check();
      assert.equal(h.started.length, 1, `resumes after ${String(reason)}`);
      assert.equal(h.schedule.status().heldReason, undefined);
    } finally {
      await h.cleanup();
    }
  }
});

test("a dot paused between the check and the start never starts (the dot file is read again)", async () => {
  const h = await harness();
  try {
    await writeFile(h.stateFile, JSON.stringify({ version: 1, anchorAt: h.now - 2 * HOUR }));
    await h.writeDot(dot());
    h.beforeSecondRead = () => writeFileSync(serveDotSettingsPath(h.env), serializeDotSettings(dot({ paused: true })));
    h.schedule.start();
    await h.schedule.check();
    assert.equal(h.started.length, 0);
    assert.match(h.schedule.status().heldReason ?? "", /paused/u);
  } finally {
    await h.cleanup();
  }
});

test("a new interval applies at the next check; missed intervals run once; a busy run is skipped", async () => {
  const h = await harness();
  try {
    await h.writeDot(dot({}, { intervalHours: 24 }));
    h.schedule.start();
    await h.schedule.check();
    h.now += 2 * HOUR;
    await h.schedule.check();
    assert.equal(h.started.length, 0, "24 hours are not over");
    await h.writeDot(dot({}, { intervalHours: 1 }));
    await h.schedule.check();
    assert.equal(h.started.length, 1, "the shorter interval applies without a restart");

    // The server was stopped for ten intervals: one run, then the next an interval later.
    h.now += 10 * HOUR;
    await h.schedule.check();
    assert.equal(h.started.length, 2);
    await h.schedule.check();
    assert.equal(h.started.length, 2, "missed times are not run one by one");

    h.now += HOUR;
    h.busy = true;
    await h.schedule.check();
    assert.equal(h.started.length, 2, "never overlaps");
    assert.match(h.logs.at(-1)!, /skipped: the previous research run is still running/u);
    h.busy = false;
    await h.schedule.check();
    assert.equal(h.started.length, 2, "the skipped time counts; the next run is an interval later");
    h.now += HOUR;
    await h.schedule.check();
    assert.equal(h.started.length, 3);
  } finally {
    await h.cleanup();
  }
});

test("a run that cannot start is retried at the next interval, not at once", async () => {
  const h = await harness();
  try {
    await writeFile(h.stateFile, JSON.stringify({ version: 1, anchorAt: h.now - 2 * HOUR }));
    await h.writeDot(dot());
    h.failStart = true;
    h.schedule.start();
    await h.schedule.check();
    assert.match(h.logs.join("\n"), /Bot research could not start: At most 4 runs/u);
    h.failStart = false;
    await h.schedule.check();
    assert.equal(h.started.length, 0);
    h.now += HOUR;
    await h.schedule.check();
    assert.equal(h.started.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("a schedule file that cannot be read holds research and is never overwritten", async () => {
  const h = await harness();
  try {
    await h.writeDot(dot());
    await writeFile(h.stateFile, "{ broken");
    h.schedule.start();
    await h.schedule.check();
    assert.equal(h.started.length, 0);
    assert.match(h.schedule.status().heldReason ?? "", /The bot's schedule file cannot be read/u);
    assert.equal(await readFile(h.stateFile, "utf8"), "{ broken");
    await writeFile(h.stateFile, JSON.stringify({ version: 1, anchorAt: 5, extra: true }));
    await h.schedule.check();
    assert.equal(h.started.length, 0, "an unknown key is invalid too");
  } finally {
    await h.cleanup();
  }
});

test("the state survives a restart of the server", async () => {
  const first = await harness();
  try {
    await first.writeDot(dot());
    first.schedule.start();
    await first.schedule.check();
    first.now += HOUR;
    await first.schedule.check();
    assert.equal(first.started.length, 1);
    first.schedule.stop();
    const restarted = new DotResearchSchedule({
      enabled: true,
      env: first.env,
      auth: { addEphemeralDevice: () => ({ deviceId: "d2", token: "t" }), removeEphemeralDevice: () => undefined } as never,
      runs: { ownerBusy: () => false, start: async () => ({ id: "after-restart" }) } as never,
      log: () => undefined,
      stateFile: first.stateFile,
      now: () => first.now + 30 * 60_000,
      checkMs: 3_600_000,
    });
    restarted.start();
    await restarted.check();
    assert.equal(restarted.status().lastRunId, "run-1", "the restarted server knows the last run");
    assert.equal(restarted.status().nextRunAt, first.now + HOUR);
    restarted.stop();
  } finally {
    await first.cleanup();
  }
});

test("the dot agents are known ids, and a plain linked user needs agent:dot explicitly", () => {
  for (const id of ["dot", "dot-research"]) assert.ok(agentProfileId.safeParse(id).success, id);
  assert.ok(!agentProfileId.safeParse("dot-other").success);
  const owner: AccessGrant = { kind: "device" };
  const plain: AccessGrant = { kind: "user", user: { id: "u", name: "guest", role: "user" } as never, permissions: new Set(["runs.start", "workspace:/work"]) };
  const granted: AccessGrant = { ...plain, permissions: new Set(["runs.start", "workspace:/work", "agent:dot"]) };
  assert.ok(dotAgentAllowed(owner, "dot"));
  assert.ok(!dotAgentAllowed(plain, "dot"), "no agent restriction does not open the owner's dot");
  assert.ok(dotAgentAllowed(plain, "default"));
  assert.throws(() => requireRunStart(plain, { cwd: "/work", agentId: "dot", mode: "build" }), /do not allow the agent dot/u);
  assert.throws(() => requireRunStart(granted, { cwd: "/work", agentId: "dot-research", mode: "build" }), /do not allow the agent dot-research/u);
  assert.doesNotThrow(() => requireRunStart(granted, { cwd: "/work", agentId: "dot", mode: "build" }));
  assert.throws(() => requireRunStart(granted, { cwd: "/work", agentId: "default", mode: "build" }), /do not allow the agent default/u, "an agent grant still restricts the others");
});
