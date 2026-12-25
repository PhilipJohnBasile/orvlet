// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure primitive schemas and presets for the 5x5 Cross-Lab Council (specs/cross-lab-5x5-council.md).
import { z } from "zod";

export const CROSS_LAB_MAX_MOTIONS = 12;
export const CROSS_LAB_MAX_FAULT_LINES = 12;
export const CROSS_LAB_MAX_CONSENSUS_POINTS = 12;
export const CROSS_LAB_MIN_QUORUM = 2;
export const CROSS_LAB_DEFAULT_QUORUM = 3;
export const CROSS_LAB_DEFAULT_MAX_STEPS = 12;
export const CROSS_LAB_MAX_STEPS_CAP = 25;

/** Built-in Orvlet CLI tools permitted during read-only-agent council seats (never writes, shell, or sibling reads). */
export const CROSS_LAB_READ_ONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "ast_grep",
  "CodeMap",
  "KnowledgeSearch",
  "SpecGrep",
  "SpecGet",
  "SpecSlice",
] as const;

export const councilProtocolSchema = z.enum(["blind-rubric", "cross-lab-5x5"]);
export type CouncilProtocol = z.infer<typeof councilProtocolSchema>;

export const crossLabExecutionModeSchema = z.enum(["text-only", "read-only-agent"]);
export type CrossLabExecutionMode = z.infer<typeof crossLabExecutionModeSchema>;

export const crossLabRosterPresetIdSchema = z.enum([
  "research-ml-5x5",
  "architecture-security-5x5",
  "product-ux-5x5",
  "custom-5x5",
]);
export type CrossLabRosterPresetId = z.infer<typeof crossLabRosterPresetIdSchema>;

export const crossLabVotingRuleSchema = z.enum(["majority", "supermajority", "unanimous"]);
export type CrossLabVotingRule = z.infer<typeof crossLabVotingRuleSchema>;

export const crossLabSeatIdSchema = z.string().regex(/^[a-z0-9-]{1,32}$/u);
export const crossLabMotionIdSchema = z.string().regex(/^M[1-9]\d{0,2}$/u);

export const crossLabMotionSchema = z.object({
  id: crossLabMotionIdSchema,
  title: z.string().trim().min(1).max(160),
  proposal: z.string().trim().min(1).max(1200),
  acceptanceGates: z.array(z.string().trim().min(1).max(320)).max(8),
  killSwitches: z.array(z.string().trim().min(1).max(320)).max(8),
  votingRule: crossLabVotingRuleSchema.default("majority"),
}).strict();
export type CrossLabMotion = z.infer<typeof crossLabMotionSchema>;

export interface CrossLabSeatTemplate {
  readonly seatId: string;
  readonly title: string;
  readonly mandate: string;
  readonly nonVoting?: boolean;
}

export interface CrossLabRosterPreset {
  readonly id: CrossLabRosterPresetId;
  readonly label: string;
  readonly summary: string;
  readonly seats: readonly CrossLabSeatTemplate[];
}

export const CROSS_LAB_5X5_PRESETS: Readonly<Record<CrossLabRosterPresetId, CrossLabRosterPreset>> = {
  "research-ml-5x5": {
    id: "research-ml-5x5",
    label: "Research & ML (5×5)",
    summary: "5 seats · Stats, pipelines, hardware, theory, and red-team",
    seats: [
      {
        seatId: "seat-1",
        title: "Data Scientist & Statistical Auditor",
        mandate: "Audit statistical validity, sample sizes, baselines, leakage, evaluation metrics, and falsifiable acceptance criteria.",
      },
      {
        seatId: "seat-2",
        title: "Data & Pipeline Systems Engineer",
        mandate: "Audit data provenance, preprocessing reproducibility, dataset hygiene, artifact schemas, and end-to-end execution reliability.",
      },
      {
        seatId: "seat-3",
        title: "Hardware & Runtime Architect",
        mandate: "Audit compute budgets, memory footprint, Apple Silicon / GPU kernels, latency bottlenecks, and deployment constraints.",
      },
      {
        seatId: "seat-4",
        title: "Domain & Learning Theory Specialist",
        mandate: "Audit theoretical soundness, inductive bias, generalization bounds, prior art alignment, and hidden modeling assumptions.",
      },
      {
        seatId: "seat-5",
        title: "Adversarial Red-Team & Opportunity-Cost Auditor",
        mandate: "Challenge every unverified assumption, identify failure modes and kill-switches, and evaluate simpler higher-leverage alternatives.",
      },
    ],
  },
  "architecture-security-5x5": {
    id: "architecture-security-5x5",
    label: "Architecture & Security (5×5)",
    summary: "5 seats · Systems, security, performance, persistence, and red-team",
    seats: [
      {
        seatId: "seat-1",
        title: "Systems & Boundary Architect",
        mandate: "Audit state ownership, module boundaries, concurrency invariants, API ergonomics, and long-term maintainability.",
      },
      {
        seatId: "seat-2",
        title: "Security & Threat Modeler",
        mandate: "Audit trust boundaries, permission isolation, secret handling, injection vectors, and fail-closed enforcement.",
      },
      {
        seatId: "seat-3",
        title: "Performance & Reliability Engineer",
        mandate: "Audit latency, memory growth, lock contention, crash/restart recovery, cancellation semantics, and backpressure.",
      },
      {
        seatId: "seat-4",
        title: "API & Persistence Steward",
        mandate: "Audit schema evolution, backward compatibility, atomic writes, workspace isolation, and replayable data contracts.",
      },
      {
        seatId: "seat-5",
        title: "Adversarial Red-Team & Scope Auditor",
        mandate: "Challenge over-engineering, surface edge cases and rollback risks, and propose crisp kill-switches and scope cuts.",
      },
    ],
  },
  "product-ux-5x5": {
    id: "product-ux-5x5",
    label: "Product & UX (5×5)",
    summary: "5 seats · Interaction, accessibility, state, workflows, and scope",
    seats: [
      {
        seatId: "seat-1",
        title: "Interaction Designer",
        mandate: "Audit task flow clarity, progressive disclosure, information hierarchy, affordances, and friction points.",
      },
      {
        seatId: "seat-2",
        title: "Accessibility & Visual Hierarchy Auditor",
        mandate: "Audit keyboard navigation, focus rings, semantic roles, contrast, typography tokens, and narrow-window legibility.",
      },
      {
        seatId: "seat-3",
        title: "Frontend State & Performance Architect",
        mandate: "Audit state ownership, render churn, optimistic updates, error/loading states, and bundle impact.",
      },
      {
        seatId: "seat-4",
        title: "User Workflow Advocate",
        mandate: "Audit real-world end-to-end user jobs, recovery from partial failures, discoverability, and zero-surprise defaults.",
      },
      {
        seatId: "seat-5",
        title: "Complexity & Scope Red-Team",
        mandate: "Cut noisy chrome, challenge unnecessary settings or tabs, and guard calm visual density.",
      },
    ],
  },
  "custom-5x5": {
    id: "custom-5x5",
    label: "Custom (5×5)",
    summary: "2–5 seats · Define your own mandates and models",
    seats: [
      { seatId: "seat-1", title: "Seat 1 Specialist", mandate: "Provide an independent technical assessment from your primary domain perspective." },
      { seatId: "seat-2", title: "Seat 2 Specialist", mandate: "Audit operational feasibility, data contracts, and concrete implementation risks." },
      { seatId: "seat-3", title: "Seat 3 Specialist", mandate: "Challenge assumptions, surface edge cases, and define falsifiable kill-switches." },
    ],
  },
};
