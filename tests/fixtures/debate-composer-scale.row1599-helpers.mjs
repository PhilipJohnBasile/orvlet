// Pure planning helpers for the row 1599 composer-scale debate fixture
// (tests/fixtures/debate-composer-scale-real-app.row1599.mjs). Everything here is data in /
// data out so the model-availability, participant-planning and transcript-comparison rules
// are unit-tested without Electron or a model server
// (tests/debate-composer-scale-helpers.row1599.test.mjs).
import { createHash } from "node:crypto";

/**
 * The fixture's smallest composer-scale room and its default size. There is no product
 * participant cap (owner decision 2026-10-20), so the fixture has no upper seat bound either;
 * the only bound is the room's own work bound below.
 */
export const MIN_PARTICIPANTS = 6;
export const DEFAULT_PARTICIPANTS = 8;
/** The room's turn ceiling (ROOM_MAX_TURNS in packages/shared/src/model-rooms/types.ts). */
export const ROOM_TURN_CEILING = 200;
/** At most this many distinct served models are seated, so one Ollama server is not thrashed. */
export const MAX_DISTINCT_MODELS = 3;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** True when the endpoint is a loopback HTTP origin; anything else would leave this Mac. */
export function isLoopbackBase(base) {
  try {
    const url = new URL(base);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The models an Ollama `/api/tags` body actually serves, as `{ name, size }` sorted by size
 * ascending (then name) so the fixture's bounded choice is deterministic. Malformed entries
 * are dropped; a non-object body yields no models.
 */
export function parseServedModels(tagsBody) {
  const models = Array.isArray(tagsBody?.models) ? tagsBody.models : [];
  const seen = new Map();
  for (const entry of models) {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!name || seen.has(name)) continue;
    const size = Number.isFinite(entry?.size) && entry.size > 0 ? entry.size : 0;
    seen.set(name, { name, size });
  }
  return [...seen.values()].sort((a, b) => a.size - b.size || a.name.localeCompare(b.name));
}

/**
 * The distinct models to seat: the caller's wanted list in its own order when given, else the
 * smallest served models (bounded wall time on one local server), at most MAX_DISTINCT_MODELS.
 */
export function chooseModels(served, wanted = []) {
  const wantedNames = [...new Set(wanted.map((name) => String(name).trim()).filter(Boolean))];
  if (wantedNames.length) {
    const byName = new Map(served.map((model) => [model.name, model]));
    return wantedNames.flatMap((name) => (byName.has(name) ? [byName.get(name)] : []));
  }
  return served.slice(0, MAX_DISTINCT_MODELS);
}

/**
 * The named self-skip reason when this Mac cannot field a real multi-model debate, or null
 * when it can. Mirrors packages/services/test/rooms-debate-real-local.row1599.test.ts: never
 * substitute a fake model — say what is missing instead.
 */
export function skipReason({ enabled, base, served, wanted = [] }) {
  if (!enabled)
    return "opt-in: set ORVLET_TEST_REAL_DEBATE=1 (runs real local models; no fakes, no cloud)";
  if (!isLoopbackBase(base))
    return `endpoint ${base} is not a loopback http origin — this fixture never leaves this Mac`;
  if (served === null)
    return `local model server unreachable at ${base} (GET /api/tags failed) — nothing real to run, not faking it`;
  const servedNames = served.map((model) => model.name);
  const wantedNames = [...new Set(wanted.map((name) => String(name).trim()).filter(Boolean))];
  const missing = wantedNames.filter((name) => !servedNames.includes(name));
  if (missing.length)
    return `wanted model(s) not served locally: ${missing.join(", ")} (served: ${servedNames.join(", ") || "none"}) — not faking it`;
  const chosen = chooseModels(served, wanted);
  if (chosen.length < 2)
    return `composer-scale debate needs at least two distinct locally served models, found ${chosen.length} (served: ${servedNames.join(", ") || "none"}) — not faking it`;
  return null;
}

const SPEAKER_PERSONAS = {
  for: "You argue FOR the motion in the topic. Answer the other side's points. At most two short sentences.",
  against:
    "You argue AGAINST the motion in the topic. Answer the other side's points. At most two short sentences.",
};
const JUDGE_PERSONA =
  "You are an impartial judge. Weigh the arguments made, decide fairly, and end with a final line VERDICT: <your decision>.";

/**
 * Seats for a debate of `total` participants (at least 6, no upper bound): alternating
 * for/against speakers spread round-robin over the chosen models, plus one judge on the largest
 * chosen model. Names are unique and free of characters the room's @name handover would split on.
 */
export function planDebateSeats(chosen, total = DEFAULT_PARTICIPANTS) {
  if (!Number.isInteger(total) || total < MIN_PARTICIPANTS)
    throw new Error(`composer-scale fixture seats at least ${MIN_PARTICIPANTS} participants, asked for ${total}`);
  if (!Array.isArray(chosen) || chosen.length < 2)
    throw new Error("composer-scale fixture needs at least two distinct chosen models");
  const speakerCount = total - 1;
  const speakers = Array.from({ length: speakerCount }, (_, index) => {
    const side = index % 2 === 0 ? "for" : "against";
    const ordinal = Math.floor(index / 2) + 1;
    return {
      name: side === "for" ? `Pro ${ordinal}` : `Con ${ordinal}`,
      role: "speaker",
      side,
      modelId: chosen[index % chosen.length].name,
      persona: SPEAKER_PERSONAS[side],
    };
  });
  const judgeModel = chosen.reduce((largest, model) => (model.size >= largest.size ? model : largest));
  const judge = { name: "Judge", role: "judge", side: "judge", modelId: judgeModel.name, persona: JUDGE_PERSONA };
  return { speakers, judge, total };
}

/**
 * The setup sheet's row order: the debate preset seats Pro, Con, Judge first and every added
 * row is a speaker, so the judge stays row 3 and the remaining speakers follow in plan order.
 */
export function seatsInRowOrder(plan) {
  const [first, second, ...rest] = plan.speakers;
  return [first, second, plan.judge, ...rest];
}

/** Speaker turns a finished debate must show: every speaker once per round. */
export function expectedSpeakerTurns(plan, rounds) {
  return plan.speakers.length * rounds;
}

/**
 * The sheet's Max turns for a debate that must finish every round before the judge: every
 * speaker turn plus a small margin, at least 40, within the room's turn ceiling. A plan whose
 * rounds need more speaker turns than the ceiling cannot finish every round (the room would go
 * to the judge at the budget), so the fixture refuses it rather than weakening its assertion.
 */
export function debateMaxTurns(plan, rounds) {
  const needed = expectedSpeakerTurns(plan, rounds);
  if (needed > ROOM_TURN_CEILING)
    throw new Error(
      `${plan.speakers.length} speakers × ${rounds} round(s) = ${needed} speaker turns exceeds the room's ${ROOM_TURN_CEILING}-turn ceiling; use fewer rounds`,
    );
  return Math.min(ROOM_TURN_CEILING, Math.max(40, needed + 5));
}

/**
 * The provider_config.json body for the disposable home: one keyless loopback provider whose
 * only models are the chosen served ones (same shape as createAcpHome / the wave20 fixtures).
 */
export function ollamaProviderConfig({ providerId, providerName, baseUrl, modelIds }) {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId,
            templateId: "ollama",
            providerName,
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl },
              personalModelIds: [...modelIds],
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: modelIds.map((modelId) => ({
          providerId,
          modelId,
          config: { properties: { contextWindow: 32_768, promptProfile: "full" } },
        })),
        manualProviderModelRules: [],
      },
      defaultModelSelection: { providerId, modelId: modelIds[0] },
    },
  };
}

/** One transcript message as read from the DOM, whitespace-normalized for stable comparison. */
export function normalizeMessageText(text) {
  return String(text ?? "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * A fingerprint of a transcript as the UI shows it: ordered `{ speaker, status, sha256 }`
 * rows. Two fingerprints are equal only when the same speakers said the same text in the
 * same order — the restart round-trip the fixture asserts.
 */
export function transcriptFingerprint(messages) {
  return messages.map((message) => ({
    speaker: String(message.speaker ?? ""),
    status: String(message.status ?? ""),
    sha256: createHash("sha256").update(normalizeMessageText(message.text), "utf8").digest("hex").slice(0, 16),
    chars: normalizeMessageText(message.text).length,
  }));
}
