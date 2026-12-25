// Run with: ORVLET_TEST_REAL_DEBATE=1 pnpm exec tsx --test packages/services/test/rooms-debate-real-local.row1599.test.ts
// Row 1599 (specs/model-rooms.md, "Debate with a judge"): the first debate run with REAL locally
// configured providers — no fakes for any speaker or the judge. A small debate (2 speakers on two
// different real local models + 1 judge, 2 rounds) runs end to end through the production room
// engine (`createRoomService` + `createRoomStore`): scheduling, verdict parsing, stop conditions
// and persistence are the real Host code. The agent port below is a thin real adapter: it builds
// each turn's messages with the production `buildRoomTurnMessages` (the same pure function the
// agent process's `runRoomTurn` calls) and generates against the local Ollama server's
// OpenAI-compatible endpoint. What this does NOT exercise is the agent-process stdio leg
// (`workspace/roomTurn`, the model registry and the read-only tool loop) — tools are off here.
// No cloud model is involved: every selection is a model the local server actually serves, and
// the test refuses to substitute a fake. When the server or a wanted model is unavailable the
// test skips with the named reason instead of failing or faking.
//
// Optional evidence file: ORVLET_TEST_REAL_DEBATE_EVIDENCE_OUT=<path.json>
// Model overrides: ORVLET_TEST_REAL_DEBATE_MODEL_A / _MODEL_B / _MODEL_JUDGE
// Endpoint override: ORVLET_TEST_REAL_DEBATE_BASE (default http://127.0.0.1:11434)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ROOM_COLOR_COUNT,
  buildRoomTurnMessages,
  nextParticipantName,
  nextRoomParticipantId,
  parseVerdict,
  roomConfigProblems,
  roomConfigSchema,
  type RoomConfig,
  type RoomParticipant,
  type RoomSnapshot,
  type RoomTurnParams,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { RoomAgentPort } from "../src/rooms/app/ports.js";
import { createRoomService, type RoomEngine } from "../src/rooms/app/roomEngine.js";
import { createRoomStore } from "../src/rooms/adapters/roomStore.js";

const ENABLED = process.env.ORVLET_TEST_REAL_DEBATE === "1";
const BASE = (process.env.ORVLET_TEST_REAL_DEBATE_BASE ?? "http://127.0.0.1:11434").replace(
  /\/+$/u,
  "",
);
const MODEL_A = process.env.ORVLET_TEST_REAL_DEBATE_MODEL_A ?? "orvlet-test-qwen30b:latest";
const MODEL_B = process.env.ORVLET_TEST_REAL_DEBATE_MODEL_B ?? "orvlet-test-llama1b:latest";
const MODEL_JUDGE = process.env.ORVLET_TEST_REAL_DEBATE_MODEL_JUDGE ?? MODEL_A;
const EVIDENCE_OUT = process.env.ORVLET_TEST_REAL_DEBATE_EVIDENCE_OUT ?? "";
const PROVIDER_ID = "ollama-local-row1599";
const TURN_TIMEOUT_MS = 240_000;
/** Strict per-request output budgets so the run finishes in minutes on small local models. */
const OUTPUT_BUDGET = { turn: 160, judge: 320, summary: 200, moderate: 128, live: 160 } as const;
const ROUNDS = 2;

interface TurnRecord {
  participantId: string;
  purpose: string;
  providerId: string;
  modelId: string;
  latencyMs: number;
  chars: number;
  sha256: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  excerpt: string;
}

function hashOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/** Models the local server actually serves; null when the server cannot be reached at all. */
async function servedModels(): Promise<string[] | null> {
  try {
    const response = await fetch(`${BASE}/api/tags`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return null;
    const body = (await response.json()) as { models?: Array<{ name?: string }> };
    return (body.models ?? []).map((model) => String(model.name ?? "")).filter(Boolean);
  } catch {
    return null;
  }
}

function realLocalAgent(records: TurnRecord[]): RoomAgentPort {
  return {
    async runTurn(request, { signal, onProgress }): Promise<RoomTurnResult> {
      const params: RoomTurnParams = {
        ...request.params,
        workspace: {
          workspacePath: request.workspace.workspacePath,
          workspaceKey: request.workspace.workspacePath,
        },
        operationId: request.operationId,
      };
      const maxOutputTokens = OUTPUT_BUDGET[params.purpose];
      const built = buildRoomTurnMessages(params, {
        contextWindow: 32_768,
        maxOutputTokens,
        promptProfile: "full",
      });
      const started = Date.now();
      const response = await fetch(`${BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: params.selection.modelId,
          messages: built.messages,
          max_tokens: maxOutputTokens,
          temperature: 0.3,
          stream: false,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
      });
      if (!response.ok)
        throw new Error(
          `local model server answered HTTP ${response.status} for ${params.selection.modelId}`,
        );
      const body = (await response.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const text = body.choices?.[0]?.message?.content ?? "";
      const usage = {
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        totalTokens:
          body.usage?.total_tokens ??
          (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0),
      };
      onProgress({ operationId: request.operationId, kind: "delta", text });
      records.push({
        participantId: params.participantId,
        purpose: params.purpose,
        providerId: params.selection.providerId,
        modelId: params.selection.modelId,
        latencyMs: Date.now() - started,
        chars: text.length,
        sha256: hashOf(text),
        usage,
        excerpt: text.replace(/\s+/gu, " ").trim().slice(0, 120),
      });
      return {
        text,
        finishReason: body.choices?.[0]?.finish_reason ?? "stop",
        usage,
        context: {
          shownMessages: built.shownMessages,
          omittedMessages: built.omittedMessages,
          promptProfile: built.promptProfile,
        },
        requestCount: 1,
        toolCallCount: 0,
      };
    },
    async answerApproval() {},
    async localLaneKey() {
      return new URL(BASE).origin;
    },
  };
}

function debateConfig(): RoomConfig {
  const brief = "Argue in at most three short sentences. Be concrete.";
  const config: RoomConfig = {
    title: "Row 1599 real local debate",
    topic: "Should a small team indent code with tabs or spaces?",
    participants: [
      {
        id: "pro",
        name: "Pro",
        colorIndex: 0,
        selection: { providerId: PROVIDER_ID, modelId: MODEL_A },
        persona: `Argue for tabs. ${brief}`,
        role: "speaker",
      },
      {
        id: "con",
        name: "Con",
        colorIndex: 1,
        selection: { providerId: PROVIDER_ID, modelId: MODEL_B },
        persona: `Argue for spaces. ${brief}`,
        role: "speaker",
      },
      {
        id: "judge",
        name: "Judge",
        colorIndex: 2,
        selection: { providerId: PROVIDER_ID, modelId: MODEL_JUDGE },
        persona:
          "Decide fairly from the arguments made. Summarise in at most three short sentences and end with exactly one final line VERDICT: <decision>.",
        role: "judge",
      },
    ],
    userParticipates: false,
    turnMode: "debate",
    debateRounds: ROUNDS,
    limits: { maxTurns: 12, stopOnConsensus: false, loopDetection: false },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
  };
  assert.equal(roomConfigSchema.safeParse(config).success, true);
  assert.deepEqual(roomConfigProblems(config), []);
  return config;
}

function until(
  engine: RoomEngine,
  roomId: string,
  predicate: (room: RoomSnapshot) => boolean,
  timeoutMs: number,
): Promise<RoomSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      void engine
        .getRoom({ roomId })
        .then((room) =>
          reject(
            new Error(
              `timeout; status ${room?.run.status} stop ${room?.run.stopReason ?? "-"} turns ${room?.run.turnCount}`,
            ),
          ),
        );
    }, timeoutMs);
    const check = (room: RoomSnapshot) => {
      if (room.roomId === roomId && predicate(room)) {
        clearTimeout(timer);
        subscription.dispose();
        resolve(room);
      }
    };
    const subscription = engine.onDidChangeRoom(check);
    void engine.getRoom({ roomId }).then((room) => room && check(room));
  });
}

test(
  "real local debate: 2 speakers on different local models + judge, verdict, persistence round-trip",
  {
    skip: ENABLED
      ? false
      : "opt-in: set ORVLET_TEST_REAL_DEBATE=1 (runs real local models; no fakes, no cloud)",
    timeout: 15 * 60_000,
  },
  async (t) => {
    const served = await servedModels();
    if (served === null)
      return t.skip(
        `local model server unreachable at ${BASE} (GET /api/tags failed) — nothing real to run, not faking it`,
      );
    const wanted = [MODEL_A, MODEL_B, MODEL_JUDGE];
    const missing = [...new Set(wanted.filter((model) => !served.includes(model)))];
    if (missing.length) {
      return t.skip(
        `wanted model(s) not served locally: ${missing.join(", ")} (served: ${served.join(", ") || "none"}) — not faking it`,
      );
    }
    assert.notEqual(
      MODEL_A,
      MODEL_B,
      "the two speakers must be different real models for a mixed debate",
    );

    const dir = await mkdtemp(join(tmpdir(), "rooms-debate-real-row1599-"));
    const records: TurnRecord[] = [];
    const agent = realLocalAgent(records);
    const engine = createRoomService({
      store: createRoomStore({ rootDir: () => dir }),
      agent,
      defaultWorkspace: () => ({ workspacePath: "/tmp" }),
    });
    const wallStarted = Date.now();
    try {
      const room = await engine.createRoom({ config: debateConfig() });
      await engine.controlRoom({ roomId: room.roomId, action: "run" });
      const done = await until(
        engine,
        room.roomId,
        (current) => current.run.status === "finished" || current.run.status === "paused",
        12 * 60_000,
      );
      const wallMs = Date.now() - wallStarted;

      // The engine finished the debate through the judge, with every request really generated.
      assert.equal(done.run.status, "finished", `run detail: ${done.run.detail ?? "-"}`);
      assert.equal(done.run.stopReason, "verdict");
      assert.ok(done.verdict && done.verdict.trim().length > 0, "a verdict decision is recorded");
      assert.deepEqual(
        records.map((record) => record.participantId),
        ["pro", "con", "pro", "con", "judge"],
      );
      assert.deepEqual(
        records.map((record) => record.modelId),
        [MODEL_A, MODEL_B, MODEL_A, MODEL_B, MODEL_JUDGE],
      );
      assert.deepEqual(
        records.map((record) => record.purpose),
        ["turn", "turn", "turn", "turn", "judge"],
      );
      for (const record of records) {
        assert.ok(record.chars > 0, `${record.participantId} produced real text`);
        assert.ok(
          record.usage.totalTokens > 0,
          `${record.participantId} reported real server usage`,
        );
      }
      const speakerTexts = done.messages.filter((message) => message.kind === "turn");
      assert.equal(speakerTexts.length, ROUNDS * 2);
      assert.equal(done.messages.filter((message) => message.kind === "verdict").length, 1);
      assert.ok(
        new Set(speakerTexts.map((message) => message.text)).size > 1,
        "speaker texts are not one canned string",
      );
      assert.deepEqual([...(done.run.localParticipantIds ?? [])].sort(), ["con", "judge", "pro"]);
      const judgeText = done.messages.find((message) => message.kind === "verdict")!.text;
      const verdictMarkerParsed = parseVerdict(judgeText) !== null;

      // Persistence: a fresh Host service over the same files reads roster, verdict and counts back.
      await engine.disposeAllAndWait();
      const next = createRoomService({
        store: createRoomStore({ rootDir: () => dir }),
        agent,
        defaultWorkspace: () => ({ workspacePath: "/tmp" }),
      });
      let reloaded: RoomSnapshot | null = null;
      try {
        reloaded = await next.getRoom({ roomId: room.roomId });
        assert.ok(reloaded);
        assert.equal(reloaded.verdict, done.verdict);
        assert.equal(reloaded.run.stopReason, "verdict");
        assert.equal(reloaded.config.participants.length, 3);
        assert.equal(
          reloaded.messages.filter((message) => message.kind === "turn").length,
          ROUNDS * 2,
        );
        assert.deepEqual(
          reloaded.messages
            .filter((message) => message.kind === "turn")
            .map((message) => hashOf(message.text)),
          speakerTexts.map((message) => hashOf(message.text)),
        );
      } finally {
        await next.disposeAllAndWait();
      }

      const evidence = {
        kind: "rooms-debate-real-local-row1599",
        endpointOrigin: new URL(BASE).origin,
        servedModels: served,
        participants: [
          { id: "pro", role: "speaker", modelId: MODEL_A },
          { id: "con", role: "speaker", modelId: MODEL_B },
          { id: "judge", role: "judge", modelId: MODEL_JUDGE },
        ],
        rounds: ROUNDS,
        wallMs,
        stopReason: done.run.stopReason,
        verdict: done.verdict,
        verdictMarkerParsed,
        verdictSource: verdictMarkerParsed
          ? "VERDICT: line parsed by parseVerdict"
          : "engine fallback: last line of judge text (roomLoop)",
        localParticipantIds: done.run.localParticipantIds ?? [],
        turns: records,
        persistenceRoundTrip: reloaded !== null && reloaded.verdict === done.verdict,
      };
      console.log(`ROW1599_EVIDENCE ${JSON.stringify(evidence)}`);
      if (EVIDENCE_OUT)
        await writeFile(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    } finally {
      await engine.disposeAllAndWait().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

function participants(count: number): RoomParticipant[] {
  const made: RoomParticipant[] = [];
  for (let index = 0; index < count; index += 1) {
    made.push({
      id: nextRoomParticipantId(made),
      name: nextParticipantName(made, made.length),
      colorIndex: index % ROOM_COLOR_COUNT,
      selection: { providerId: PROVIDER_ID, modelId: "m" },
      persona: "",
      role: "speaker",
    });
  }
  return made;
}

function capConfig(count: number): RoomConfig {
  return {
    title: "Cap probe",
    topic: "How many models fit?",
    participants: participants(count),
    userParticipates: false,
    turnMode: "round-robin",
    debateRounds: 1,
    limits: { maxTurns: 12, stopOnConsensus: false, loopDetection: false },
    tools: { mode: "off", askEveryUse: true },
    scope: { kind: "global" },
  };
}

// The participant-count question, as evidence (specs/model-rooms.md, "Participants"; owner
// decision 2026-10-20): there is no fixed participant cap. A room past the retired 64 bound is
// validated, created, persisted and read back by a fresh Host service — never truncated.
test("no participant cap: a 100-participant room validates, is created, persists and reads back intact", async () => {
  assert.equal(roomConfigSchema.safeParse(capConfig(100)).success, true);
  assert.deepEqual(roomConfigProblems(capConfig(100)), []);

  const dir = await mkdtemp(join(tmpdir(), "rooms-cap-row1599-"));
  const make = () =>
    createRoomService({
      store: createRoomStore({ rootDir: () => dir }),
      agent: realLocalAgent([]),
      defaultWorkspace: () => ({ workspacePath: "/tmp" }),
    });
  const engine = make();
  let reader: RoomEngine | undefined;
  try {
    const created = await engine.createRoom({ config: capConfig(100) });
    assert.equal(created.config.participants.length, 100);
    await engine.disposeAllAndWait();
    reader = make();
    const reread = await reader.getRoom({ roomId: created.roomId });
    assert.ok(reread, "a fresh Host service reads the room file back");
    assert.equal(reread.config.participants.length, 100, "every seat round-trips");
    assert.deepEqual(
      reread.config.participants.map((participant) => participant.name),
      created.config.participants.map((participant) => participant.name),
    );
  } finally {
    await engine.disposeAllAndWait().catch(() => undefined);
    await reader?.disposeAllAndWait().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
