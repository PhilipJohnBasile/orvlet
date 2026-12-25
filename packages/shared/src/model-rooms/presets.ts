/**
 * Rooms (specs/model-rooms.md, "Participants"): presets that fill the setup sheet. Every field stays
 * editable; a preset never chooses a model the user has not configured.
 */
import type { ModelSelection } from "../model-selection.js";
import {
  ROOM_DEFAULT_MAX_TURNS,
  ROOM_LIVE_DEFAULTS,
  type RoomConfig,
  type RoomParticipant,
  type RoomParticipantRole,
  type RoomScope,
  type RoomTurnMode,
} from "./types.js";

export const ROOM_PRESET_IDS = ["blank", "live", "debate", "brainstorm", "interview", "code-review", "socratic"] as const;
export type RoomPresetId = (typeof ROOM_PRESET_IDS)[number];

interface PresetSeat {
  name: string;
  role: RoomParticipantRole;
  persona: string;
}

interface PresetDefinition {
  label: string;
  description: string;
  turnMode: RoomTurnMode;
  maxTurns: number;
  userParticipates: boolean;
  stopOnConsensus: boolean;
  topic: string;
  seats: PresetSeat[];
}

export const ROOM_PRESETS: Record<RoomPresetId, PresetDefinition> = {
  blank: {
    label: "Two models, blank",
    description: "Two models take turns. No personas.",
    turnMode: "round-robin",
    maxTurns: ROOM_DEFAULT_MAX_TURNS,
    userParticipates: false,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Model A", role: "speaker", persona: "" },
      { name: "Model B", role: "speaker", persona: "" },
    ],
  },
  live: {
    label: "Live chat",
    description: "Three models chat freely, sometimes at the same time; you can jump in any time.",
    turnMode: "live",
    maxTurns: 20,
    userParticipates: true,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Model A", role: "speaker", persona: "" },
      { name: "Model B", role: "speaker", persona: "" },
      { name: "Model C", role: "speaker", persona: "" },
    ],
  },
  debate: {
    label: "Debate: pro vs con + judge",
    description: "Two debaters argue for three rounds, then a judge decides.",
    turnMode: "debate",
    maxTurns: 20,
    userParticipates: false,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Pro", role: "speaker", persona: "You argue FOR the motion. Make concrete, honest arguments and answer the other side's points." },
      { name: "Con", role: "speaker", persona: "You argue AGAINST the motion. Make concrete, honest arguments and answer the other side's points." },
      { name: "Judge", role: "judge", persona: "You are an impartial judge. You weigh evidence and reasoning, not style." },
    ],
  },
  brainstorm: {
    label: "Brainstorm",
    description: "Three models build on each other's ideas and hand over by @name.",
    turnMode: "free-form",
    maxTurns: 15,
    userParticipates: false,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Generator", role: "speaker", persona: "You propose many varied ideas quickly. Quantity first." },
      { name: "Builder", role: "speaker", persona: "You pick the most promising ideas and make them concrete and actionable." },
      { name: "Critic", role: "speaker", persona: "You find weaknesses and risks, and suggest how to fix them. Be constructive." },
    ],
  },
  interview: {
    label: "Interview",
    description: "One model interviews another about a subject.",
    turnMode: "round-robin",
    maxTurns: 12,
    userParticipates: false,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Interviewer", role: "speaker", persona: "You interview the expert. Ask one focused question at a time and follow up on vague answers." },
      { name: "Expert", role: "speaker", persona: "You are a knowledgeable expert. Answer precisely, say when you are unsure." },
    ],
  },
  "code-review": {
    label: "Code review: author vs reviewer",
    description: "An author defends a change, a reviewer looks for defects.",
    turnMode: "round-robin",
    maxTurns: 8,
    userParticipates: false,
    stopOnConsensus: true,
    topic: "",
    seats: [
      { name: "Author", role: "speaker", persona: "You wrote the code under discussion. Explain your decisions and accept valid criticism." },
      { name: "Reviewer", role: "speaker", persona: "You review the code for correctness, security, data loss and maintainability. Point at specifics." },
    ],
  },
  socratic: {
    label: "Socratic tutor",
    description: "A tutor guides a student by questions; you take part.",
    turnMode: "round-robin",
    maxTurns: 12,
    userParticipates: true,
    stopOnConsensus: false,
    topic: "",
    seats: [
      { name: "Tutor", role: "speaker", persona: "You teach by asking guiding questions instead of giving answers. Keep each message short." },
      { name: "Student", role: "speaker", persona: "You are a curious student. You answer the tutor's questions honestly, including your mistakes." },
    ],
  },
};

function slug(index: number): string {
  return `p${index + 1}`;
}

/** A room configuration from a preset. Models are assigned in order and repeat when there are fewer models than seats. */
export function createRoomConfigFromPreset(
  presetId: RoomPresetId,
  models: readonly ModelSelection[],
  scope: RoomScope,
  topic = "",
): RoomConfig | null {
  if (models.length === 0) return null;
  const preset = ROOM_PRESETS[presetId];
  const participants: RoomParticipant[] = preset.seats.map((seat, index) => ({
    id: slug(index),
    name: seat.name,
    colorIndex: index % 9,
    selection: { ...models[index % models.length]! },
    persona: seat.persona,
    role: seat.role,
  }));
  return {
    title: preset.label,
    topic: topic || preset.topic || "",
    participants,
    userParticipates: preset.userParticipates,
    turnMode: preset.turnMode,
    debateRounds: 3,
    limits: {
      maxTurns: preset.maxTurns,
      stopOnConsensus: preset.stopOnConsensus,
      loopDetection: true,
    },
    tools: { mode: "off", askEveryUse: true },
    scope,
    ...(preset.turnMode === "live" ? { live: { ...ROOM_LIVE_DEFAULTS } } : {}),
  };
}

/** The next free participant id of a configuration. */
export function nextRoomParticipantId(participants: readonly Pick<RoomParticipant, "id">[]): string {
  for (let index = 0; ; index += 1) {
    const id = slug(index);
    if (!participants.some((participant) => participant.id === id)) return id;
  }
}

/**
 * Default name for a newly added participant: "Model A"…"Model Z", then "Model 27", "Model 28"…
 * Always matches the participant-name rules and never reuses a name already in the room
 * (case-insensitive), so adding models stays valid at any count (there is no participant cap).
 */
export function nextParticipantName(participants: readonly Pick<RoomParticipant, "name">[], index: number): string {
  const taken = new Set(participants.map((participant) => participant.name.trim().toLowerCase()));
  for (let candidate = index; ; candidate += 1) {
    const name = candidate < 26 ? `Model ${String.fromCharCode(65 + candidate)}` : `Model ${candidate + 1}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}
