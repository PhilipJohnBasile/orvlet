// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/idle-cache-compaction-row1646.test.ts
// specs/prompt-cache-idle.md (ledger row 1646): the cache lifetime of the controls actually sent,
// the idle compaction plan and the resume estimate under a simulated clock, and the scheduler that
// turns a due plan into exactly one ordinary `compact` command, never while the task is busy or has
// queued input, and not at all for a local engine or when the setting is off.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_IDLE_CACHE_COMPACTION,
  IDLE_CACHE_COMPACTION_LEAD_MS,
  PROMPT_CACHE_LIFETIME_MS,
  RESUME_WARNING_MIN_TOKENS,
  estimateResume,
  normalizeIdleCacheCompaction,
  planIdleCacheCompaction,
  promptCacheLifetimeMs,
} from "@orvlet/shared/prompt-cache-idle";
import type { ProviderCacheControls } from "@orvlet/shared/provider-cache-controls";
import { createIdleCacheCompactionScheduler } from "../src/orvlet-protocol/idle-cache-compaction.ts";
import { resumePrefillNoticeText, resumeWarningText } from "../../../../../packages/ui/src/v4/resumeCostWarning.ts";

const HOUR = 3_600_000;
const on = { enabled: true, minTokens: 50_000 };

function controls(partial: Partial<ProviderCacheControls>): ProviderCacheControls {
  return {
    surface: "anthropic",
    partition: { state: "not_sent" },
    breakpoints: { state: "sent", count: 2, ttls: ["1h"] },
    retention: { state: "not_requested" },
    warming: "not_wired",
    appendOnlyUpdates: "not_wired",
    ...partial,
  } as ProviderCacheControls;
}

test("the lifetime follows the controls that were sent", () => {
  assert.equal(promptCacheLifetimeMs(controls({})), PROMPT_CACHE_LIFETIME_MS.anthropicExtended);
  assert.equal(promptCacheLifetimeMs(controls({ breakpoints: { state: "sent", count: 1, ttls: [] } })), 5 * 60_000);
  assert.equal(promptCacheLifetimeMs(controls({ breakpoints: { state: "none", count: 0, ttls: [] } })), undefined);
  assert.equal(
    promptCacheLifetimeMs(controls({ surface: "openai", retention: { state: "sent", value: "24h" } })),
    24 * HOUR,
  );
  assert.equal(promptCacheLifetimeMs(controls({ surface: "openai" })), 5 * 60_000);
  assert.equal(promptCacheLifetimeMs(controls({ surface: "orvlet-engine" })), undefined);
  assert.equal(promptCacheLifetimeMs(controls({ surface: "other" })), undefined);
  assert.equal(promptCacheLifetimeMs(undefined), undefined);
});

test("an idle 200K-token task with a 1-hour cache is planned just before expiry", () => {
  const lastRequestAt = 1_000_000;
  const base = { preference: on, lastRequestAt, lifetimeMs: HOUR, contextTokens: 200_000, local: false };
  const plan = planIdleCacheCompaction({ ...base, now: lastRequestAt + 60_000 });
  assert.deepEqual(plan, { kind: "schedule", dueAt: lastRequestAt + HOUR - IDLE_CACHE_COMPACTION_LEAD_MS, expiresAt: lastRequestAt + HOUR });
  assert.equal(planIdleCacheCompaction({ ...base, now: lastRequestAt + HOUR }).kind, "expired");
  assert.equal(planIdleCacheCompaction({ ...base, now: lastRequestAt, preference: DEFAULT_IDLE_CACHE_COMPACTION }).kind, "off");
  assert.equal(planIdleCacheCompaction({ ...base, now: lastRequestAt, contextTokens: 10_000 }).kind, "below_minimum");
  assert.equal(planIdleCacheCompaction({ ...base, now: lastRequestAt, local: true }).kind, "local");
  assert.equal(planIdleCacheCompaction({ ...base, now: lastRequestAt, lifetimeMs: undefined }).kind, "no_cache");
  assert.deepEqual(normalizeIdleCacheCompaction({ enabled: true, minTokens: 5 }), DEFAULT_IDLE_CACHE_COMPACTION);
});

test("the resume estimate: cached, expired with the user's price, local prefill time", () => {
  const lastRequestAt = 0;
  assert.equal(
    estimateResume({ lastRequestAt, lifetimeMs: HOUR, contextTokens: 200_000, now: 30 * 60_000, local: false }).kind,
    "cached",
  );
  const expired = estimateResume({
    lastRequestAt,
    lifetimeMs: HOUR,
    contextTokens: 200_000,
    now: 2 * HOUR,
    local: false,
    inputPerMillionUsd: 3,
  });
  assert.deepEqual(expired, { kind: "expired", uncachedTokens: 200_000, idleMs: 2 * HOUR, costUsd: 0.6 });
  const warning = resumeWarningText(expired);
  assert.ok(warning);
  assert.match(warning.description, /about 200,000 input tokens uncached \(about \$0\.60/u);
  assert.match(warning.description, /idle for 120 min/u);
  assert.equal(resumeWarningText({ kind: "expired", uncachedTokens: RESUME_WARNING_MIN_TOKENS - 1, idleMs: HOUR }), undefined);
  assert.deepEqual(
    estimateResume({ lastRequestAt, lifetimeMs: undefined, contextTokens: 120_000, now: HOUR, local: true, prefillTokensPerSecond: 1_000 }),
    { kind: "local", contextTokens: 120_000, prefillSeconds: 120, idleMs: HOUR },
  );
  // No measured speed: no prefill time, never guessed; no last request: no idle time.
  assert.deepEqual(
    estimateResume({ lastRequestAt: undefined, lifetimeMs: undefined, contextTokens: 120_000, now: HOUR, local: true }),
    { kind: "local", contextTokens: 120_000 },
  );
  // The composer's local notice (row 1646): the estimated prefill time after an idle stretch.
  const notice = resumePrefillNoticeText({ kind: "local", contextTokens: 120_000, prefillSeconds: 120, idleMs: HOUR });
  assert.ok(notice);
  assert.match(notice, /about 120,000 tokens/u);
  assert.match(notice, /an estimated 2 min of prefill/u);
  assert.match(
    resumePrefillNoticeText({ kind: "local", contextTokens: 60_000, prefillSeconds: 40.1, idleMs: 6 * 60_000 }) ?? "",
    /an estimated 40 s of prefill/u,
  );
  assert.equal(resumePrefillNoticeText({ kind: "local", contextTokens: 120_000, idleMs: HOUR }), undefined, "no speed: no notice");
  assert.equal(resumePrefillNoticeText({ kind: "local", contextTokens: 120_000, prefillSeconds: 120, idleMs: 60_000 }), undefined, "not idle long");
  assert.equal(resumePrefillNoticeText({ kind: "local", contextTokens: 9_000, prefillSeconds: 4, idleMs: HOUR }), undefined, "short prefill");
  assert.equal(resumePrefillNoticeText(expired), undefined, "cloud estimates use the cost dialog");
});

interface FakeRecord {
  app: {
    sessionId: string;
    runtime: {
      getActiveForegroundExecutionId(): string | undefined;
      getActiveTurnInfo(): unknown;
    };
  };
  activeAbortController?: AbortController;
}

function harness(options: { lifetimeMs?: number; local?: boolean; tokens?: number; enabled?: boolean; queued?: () => number }) {
  let clock = 10_000_000;
  const executed: Array<Record<string, unknown>> = [];
  const record: FakeRecord = {
    app: {
      sessionId: "sess_idle",
      runtime: { getActiveForegroundExecutionId: () => undefined, getActiveTurnInfo: () => undefined },
    },
  };
  const context = {
    sessions: new Map([["sess_idle", record]]),
    appRuntimePreferences: { idleCacheCompaction: { enabled: options.enabled ?? true, minTokens: 50_000 } },
    logger: undefined,
  };
  // The last request was answered so that the cache expires 145 ms from "now": due in 100 ms.
  const lifetimeMs = options.lifetimeMs ?? HOUR;
  const lastAt = clock - lifetimeMs + IDLE_CACHE_COMPACTION_LEAD_MS + 100;
  const scheduler = createIdleCacheCompactionScheduler({
    context: context as never,
    execute: async (envelope) => {
      executed.push(envelope as unknown as Record<string, unknown>);
    },
    queueLength: () => options.queued?.() ?? 0,
    now: () => clock,
    readFacts: () => ({
      usage: { at: lastAt, inputTokens: options.tokens ?? 200_000, cacheReadTokens: 190_000, cacheWriteTokens: 0 },
      lifetimeMs: options.local ? undefined : lifetimeMs,
      local: options.local ?? false,
    }),
  });
  return {
    record: record as never,
    raw: record,
    scheduler,
    executed,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("through the real protocol agent: the preference is accepted and session/estimateResume answers", { timeout: 90_000 }, async () => {
  const { startProtocolAgent } = await import("./v4-host-harness.ts");
  const agent = await startProtocolAgent(() => ({ text: "Hello there." }), { modelProperties: { promptProfile: "full" } });
  try {
    const updated = await agent.host.call("workspace/updateCompactionPreferences", {
      workspace: { workspacePath: agent.home.workspace, workspaceKey: agent.home.workspace },
      preferences: { idleCacheCompaction: { enabled: true, minTokens: 1_000 } },
    });
    assert.equal(updated.error, undefined, JSON.stringify(updated.error));
    assert.deepEqual((updated.result as { idleCacheCompaction?: unknown }).idleCacheCompaction, { enabled: true, minTokens: 1_000 });
    const ack = await agent.host.command("createSession", null, { workspaceId: agent.home.workspace, config: { mode: "build" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await agent.host.subscribe(sessionId);
    await agent.host.command("sendText", sessionId, { text: "Say hello." });
    await agent.host.waitForAnswer(sessionId, "Hello there.", 30_000);
    const estimate = await agent.host.call("session/estimateResume", { sessionId, inputPerMillionUsd: 3 });
    assert.equal(estimate.error, undefined, JSON.stringify(estimate.error));
    const result = estimate.result as { sessionId: string; estimate: { kind: string; contextTokens?: number } };
    assert.equal(result.sessionId, sessionId);
    // A loopback provider has no prompt cache Orvlet knows of: the estimate says so instead of guessing.
    assert.equal(result.estimate.kind, "unknown");
    assert.ok((result.estimate.contextTokens ?? 0) > 0, "the size comes from the last request's reported usage");
  } finally {
    await agent.close();
  }
});

test("the scheduler sends one ordinary compact command when the plan is due", async () => {
  const h = harness({});
  h.scheduler.noteIdle(h.record);
  assert.equal(h.scheduler.isScheduled("sess_idle"), true);
  h.advance(150);
  await wait(250);
  assert.equal(h.executed.length, 1, "compacted once");
  assert.equal(h.executed[0]!.type, "compact");
  assert.equal(h.executed[0]!.clientId, "idle-cache-compaction");
  assert.deepEqual(h.executed[0]!.payload, {});
  assert.equal(h.scheduler.isScheduled("sess_idle"), false);
});

test("nothing is compacted while a turn runs, input is queued, for a local engine or with the setting off", async () => {
  const busy = harness({});
  busy.scheduler.noteIdle(busy.record);
  busy.raw.activeAbortController = new AbortController();
  busy.advance(150);
  await wait(250);
  assert.equal(busy.executed.length, 0, "busy: the turn's end schedules again instead");

  const queued = harness({ queued: () => 1 });
  queued.scheduler.noteIdle(queued.record);
  queued.advance(150);
  await wait(250);
  assert.equal(queued.executed.length, 0, "queued input runs first");

  const local = harness({ local: true });
  local.scheduler.noteIdle(local.record);
  assert.equal(local.scheduler.isScheduled("sess_idle"), false, "a local engine is never compacted for its cache");

  const off = harness({ enabled: false });
  off.scheduler.noteIdle(off.record);
  assert.equal(off.scheduler.isScheduled("sess_idle"), false);

  const small = harness({ tokens: 20_000 });
  small.scheduler.noteIdle(small.record);
  assert.equal(small.scheduler.isScheduled("sess_idle"), false, "below the minimum size");
});

test("after the idle compaction the task is idle again, but the cleared facts plan nothing more", async () => {
  // The compaction's end makes the task idle again (afterLegacyStateMutation → noteIdle). The
  // runtime forgets the last request fact on compaction (specs/prompt-cache-idle.md), so the
  // scheduler must not compact again while the old cache would still be alive.
  let clock = 10_000_000;
  let usage: { at: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | undefined = {
    at: clock - HOUR + IDLE_CACHE_COMPACTION_LEAD_MS + 100,
    inputTokens: 200_000,
    cacheReadTokens: 190_000,
    cacheWriteTokens: 0,
  };
  const executed: unknown[] = [];
  const record = {
    app: { sessionId: "sess_idle", runtime: { getActiveForegroundExecutionId: () => undefined, getActiveTurnInfo: () => undefined } },
  };
  let scheduler: ReturnType<typeof createIdleCacheCompactionScheduler> | undefined;
  scheduler = createIdleCacheCompactionScheduler({
    context: { sessions: new Map([["sess_idle", record]]), appRuntimePreferences: { idleCacheCompaction: on }, logger: undefined } as never,
    execute: async (envelope) => {
      executed.push(envelope);
      usage = undefined; // what the runtime's compaction commit does
      scheduler!.noteIdle(record as never); // what the compaction's state mutation does
    },
    queueLength: () => 0,
    now: () => clock,
    readFacts: () => ({ usage, lifetimeMs: HOUR, local: false }),
  });
  scheduler.noteIdle(record as never);
  clock += 150;
  await wait(250);
  assert.equal(executed.length, 1, "compacted once");
  assert.equal(scheduler.isScheduled("sess_idle"), false, "nothing is scheduled after the compaction");
  await wait(150);
  assert.equal(executed.length, 1, "and it is not repeated");
});
