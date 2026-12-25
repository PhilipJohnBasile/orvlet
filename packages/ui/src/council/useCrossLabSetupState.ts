// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local draft state & validation hook for 5x5 Cross-Lab Council setup.
import { useRef, useState } from "react";
import {
  COUNCIL_MAX_SEATS,
  COUNCIL_PRESETS,
  CROSS_LAB_5X5_PRESETS,
  councilSessionConfigSchema,
  planDiverseCrossLabSeats,
  type CouncilSeatConfig,
  type CouncilSessionConfig,
  type CrossLabExecutionMode,
  type CrossLabRosterPresetId,
} from "@orvlet/shared/model-comparisons";
import type { CrossLabModelChoice, CrossLabSeatDraft } from "./CrossLabSetupSection.js";

function buildDraftSeats(
  presetId: CrossLabRosterPresetId,
  choices: readonly CrossLabModelChoice[],
  executionMode: CrossLabExecutionMode,
  nextIdRef: { current: number },
): CrossLabSeatDraft[] {
  const templates = CROSS_LAB_5X5_PRESETS[presetId].seats;
  const eligible = choices.filter((choice) =>
    !choice.isExternalAgent || (executionMode === "read-only-agent" ? Boolean(choice.readOnlySupported) : true),
  );
  if (eligible.length > 0) {
    const planned = planDiverseCrossLabSeats(eligible, templates);
    return planned.map((seat) => ({ ...seat, id: nextIdRef.current++ }));
  }
  return templates.map((template) => ({
    id: nextIdRef.current++,
    seatId: template.seatId,
    title: template.title,
    role: template.title,
    mandate: template.mandate,
    model: "",
  }));
}

export function useCrossLabSetupState(
  initialRosterPresetId: CrossLabRosterPresetId,
  choices: readonly CrossLabModelChoice[],
) {
  const nextSeatKey = useRef(100);
  const [rosterPresetId, setRosterPresetId] = useState<CrossLabRosterPresetId>(initialRosterPresetId);
  const [executionMode, setExecutionMode] = useState<CrossLabExecutionMode>("read-only-agent");
  const [seats, setSeats] = useState<CrossLabSeatDraft[]>(() =>
    buildDraftSeats(initialRosterPresetId, choices, "read-only-agent", nextSeatKey),
  );
  const [chairModelOverride, setChairModelOverride] = useState("");
  const [quorum, setQuorum] = useState(3);
  const [pauseBeforeWave2, setPauseBeforeWave2] = useState(true);

  const chairChoices = choices.filter((c) => !c.isExternalAgent);
  const chairModel =
    chairModelOverride ||
    seats.find((s) => chairChoices.some((c) => c.id === s.model))?.model ||
    chairChoices[0]?.id ||
    "";

  function selectPreset(nextPreset: CrossLabRosterPresetId) {
    setRosterPresetId(nextPreset);
    const nextSeats = buildDraftSeats(nextPreset, choices, executionMode, nextSeatKey);
    setSeats(nextSeats);
    setQuorum(Math.min(3, nextSeats.length));
  }

  function autoDiversify() {
    const templates = seats.map((seat, idx) => ({
      seatId: seat.seatId ?? `seat-${idx + 1}`,
      title: seat.title ?? seat.role ?? `Seat ${idx + 1}`,
      mandate: seat.mandate ?? "",
      nonVoting: seat.nonVoting,
    }));
    const eligible = choices.filter((choice) =>
      !choice.isExternalAgent || (executionMode === "read-only-agent" ? Boolean(choice.readOnlySupported) : true),
    );
    const planned = planDiverseCrossLabSeats(eligible, templates);
    setSeats(planned.map((seat, idx) => ({ ...seat, id: seats[idx]?.id ?? nextSeatKey.current++ })));
  }

  function addSeat() {
    if (seats.length >= COUNCIL_MAX_SEATS) return;
    const index = seats.length + 1;
    setSeats((current) => [
      ...current,
      {
        id: nextSeatKey.current++,
        seatId: `seat-${index}`,
        title: `Seat ${index} Specialist`,
        role: `Seat ${index} Specialist`,
        mandate: "",
        model: chairChoices[0]?.id ?? "",
      },
    ]);
  }

  function removeSeat(id: number) {
    setSeats((current) => {
      const next = current.filter((seat) => seat.id !== id);
      setQuorum((q) => Math.max(2, Math.min(q, next.length)));
      return next;
    });
  }

  function patchSeat(id: number, patch: Partial<CouncilSeatConfig>) {
    setSeats((current) => current.map((seat) => (seat.id === id ? { ...seat, ...patch } : seat)));
  }

  function buildValidatedConfig(): { ok: true; config: CouncilSessionConfig } | { ok: false; message: string } {
    const enabledIds = new Set(choices.map((c) => c.id));
    if (seats.some((s) => !s.model || !enabledIds.has(s.model))) {
      return { ok: false, message: "Assign an enabled model or eligible agent to every seat." };
    }
    if (!chairModel || !chairChoices.some((c) => c.id === chairModel)) {
      return { ok: false, message: "Choose an enabled provider or local model as the Chair." };
    }
    const presetForLegacy =
      rosterPresetId === "architecture-security-5x5"
        ? "code-review"
        : rosterPresetId === "product-ux-5x5"
          ? "design-critique"
          : "decision";
    const parsed = councilSessionConfigSchema.safeParse({
      preset: presetForLegacy,
      protocol: "cross-lab-5x5",
      executionMode,
      rosterPresetId,
      quorum: Math.min(quorum, seats.filter((s) => !s.nonVoting).length),
      autoAdvanceWave2: !pauseBeforeWave2,
      chairModel,
      rubric: [...COUNCIL_PRESETS[presetForLegacy].rubric],
      seats: seats.map((seat, idx) => ({
        seatId: seat.seatId ?? `seat-${idx + 1}`,
        title: seat.title?.trim() || seat.role?.trim() || `Seat ${idx + 1}`,
        role: seat.title?.trim() || seat.role?.trim() || `Seat ${idx + 1}`,
        mandate: seat.mandate?.trim() || undefined,
        model: seat.model,
        fallbackModel: seat.fallbackModel || undefined,
        localExecution: seat.localExecution || undefined,
        nonVoting: seat.nonVoting || undefined,
      })),
    });
    if (!parsed.success) {
      return { ok: false, message: parsed.error.issues[0]?.message ?? "Check seat titles, models, and quorum." };
    }
    return { ok: true, config: parsed.data };
  }

  return {
    rosterPresetId,
    executionMode,
    setExecutionMode,
    seats,
    chairChoices,
    chairModel,
    setChairModel: setChairModelOverride,
    quorum,
    setQuorum,
    pauseBeforeWave2,
    setPauseBeforeWave2,
    selectPreset,
    autoDiversify,
    addSeat,
    removeSeat,
    patchSeat,
    buildValidatedConfig,
  };
}
