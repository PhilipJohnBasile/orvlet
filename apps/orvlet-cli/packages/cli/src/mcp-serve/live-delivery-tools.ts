// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Clean-room Live-Delivery MCP milestone & steering primitives (`ld_begin`, `ld_publish`,
// `ld_status`, `ld_done`; `specs/qwen-execution-hardening.md` §16).
// Single-owner per-session tracker supporting incremental shippable milestones, mid-task user
// steering injection after tool calls, and premature-completion budget guards.

import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

const MAX_TEXT_CHARS = 4_000;
const MAX_ARTIFACTS = 32;
const MAX_MILESTONES = 100;

export interface LiveDeliveryMilestone {
  readonly index: number;
  readonly milestone: string;
  readonly summary: string;
  readonly artifacts: readonly string[];
  readonly publishedAtMs: number;
}

export interface LiveDeliverySteeringItem {
  readonly id: string;
  readonly message: string;
  readonly queuedAtMs: number;
}

export interface LiveDeliveryStateSnapshot {
  readonly active: boolean;
  readonly completed: boolean;
  readonly goal?: string;
  readonly targetMilestones: number;
  readonly publishedCount: number;
  readonly remainingMilestones: number;
  readonly milestones: readonly LiveDeliveryMilestone[];
  readonly pendingSteeringCount: number;
  readonly startedAtMs?: number;
  readonly completedAtMs?: number;
  readonly finalSummary?: string;
}

export class LiveDeliverySessionTracker {
  private readonly now: () => number;
  private active = false;
  private completed = false;
  private goal?: string;
  private targetMilestones = 1;
  private startedAtMs?: number;
  private completedAtMs?: number;
  private finalSummary?: string;
  private milestones: LiveDeliveryMilestone[] = [];
  private steeringQueue: LiveDeliverySteeringItem[] = [];
  private steeringSeq = 0;

  constructor(options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  enqueueSteering(message: string): LiveDeliverySteeringItem | null {
    const trimmed = message.trim();
    if (!trimmed) return null;
    this.steeringSeq += 1;
    const item: LiveDeliverySteeringItem = {
      id: `ld-steer-${this.steeringSeq}`,
      message: trimmed.slice(0, MAX_TEXT_CHARS),
      queuedAtMs: this.now(),
    };
    this.steeringQueue.push(item);
    return item;
  }

  begin(input: { readonly goal: string; readonly targetMilestones?: number }): LiveDeliveryStateSnapshot {
    this.active = true;
    this.completed = false;
    this.goal = input.goal.trim();
    this.targetMilestones = Math.max(1, Math.min(MAX_MILESTONES, input.targetMilestones ?? 1));
    this.startedAtMs = this.now();
    this.completedAtMs = undefined;
    this.finalSummary = undefined;
    this.milestones = [];
    return this.snapshot();
  }

  publish(input: {
    readonly milestone: string;
    readonly summary: string;
    readonly artifacts?: readonly string[];
  }): {
    readonly ok: true;
    readonly milestone: LiveDeliveryMilestone;
    readonly steeringFeedback: readonly LiveDeliverySteeringItem[];
    readonly state: LiveDeliveryStateSnapshot;
  } | { readonly ok: false; readonly error: string } {
    if (!this.active) {
      return { ok: false, error: "No active live-delivery session. Call ld_begin first." };
    }
    const item: LiveDeliveryMilestone = {
      index: this.milestones.length + 1,
      milestone: input.milestone.trim(),
      summary: input.summary.trim(),
      artifacts: (input.artifacts ?? []).slice(0, MAX_ARTIFACTS),
      publishedAtMs: this.now(),
    };
    this.milestones.push(item);
    const steeringFeedback = this.steeringQueue.splice(0, this.steeringQueue.length);
    return {
      ok: true,
      milestone: item,
      steeringFeedback,
      state: this.snapshot(),
    };
  }

  status(options: { readonly drainSteering?: boolean } = {}): {
    readonly state: LiveDeliveryStateSnapshot;
    readonly steeringFeedback: readonly LiveDeliverySteeringItem[];
  } {
    const steeringFeedback =
      options.drainSteering === true ? this.steeringQueue.splice(0, this.steeringQueue.length) : [];
    return {
      state: this.snapshot(),
      steeringFeedback,
    };
  }

  done(input: {
    readonly summary: string;
    readonly force?: boolean;
  }): {
    readonly completed: boolean;
    readonly blocked: boolean;
    readonly reason?: string;
    readonly steeringFeedback: readonly LiveDeliverySteeringItem[];
    readonly state: LiveDeliveryStateSnapshot;
  } {
    if (!this.active) {
      return {
        completed: false,
        blocked: true,
        reason: "No active live-delivery session. Call ld_begin before ld_done.",
        steeringFeedback: [],
        state: this.snapshot(),
      };
    }
    if (this.steeringQueue.length > 0 && input.force !== true) {
      const steeringFeedback = this.steeringQueue.splice(0, this.steeringQueue.length);
      return {
        completed: false,
        blocked: true,
        reason: `Unaddressed user steering feedback (${steeringFeedback.length}) must be processed before completion.`,
        steeringFeedback,
        state: this.snapshot(),
      };
    }
    if (this.milestones.length < this.targetMilestones && input.force !== true) {
      return {
        completed: false,
        blocked: true,
        reason: `Milestone budget remaining: published ${this.milestones.length}/${this.targetMilestones} milestones. Publish remaining milestones or pass force:true.`,
        steeringFeedback: [],
        state: this.snapshot(),
      };
    }
    this.active = false;
    this.completed = true;
    this.completedAtMs = this.now();
    this.finalSummary = input.summary.trim();
    const steeringFeedback = this.steeringQueue.splice(0, this.steeringQueue.length);
    return {
      completed: true,
      blocked: false,
      steeringFeedback,
      state: this.snapshot(),
    };
  }

  snapshot(): LiveDeliveryStateSnapshot {
    return {
      active: this.active,
      completed: this.completed,
      ...(this.goal !== undefined ? { goal: this.goal } : {}),
      targetMilestones: this.targetMilestones,
      publishedCount: this.milestones.length,
      remainingMilestones: Math.max(0, this.targetMilestones - this.milestones.length),
      milestones: [...this.milestones],
      pendingSteeringCount: this.steeringQueue.length,
      ...(this.startedAtMs !== undefined ? { startedAtMs: this.startedAtMs } : {}),
      ...(this.completedAtMs !== undefined ? { completedAtMs: this.completedAtMs } : {}),
      ...(this.finalSummary !== undefined ? { finalSummary: this.finalSummary } : {}),
    };
  }
}

export const liveDeliveryInputSchemas = {
  ld_begin: z
    .object({
      goal: z.string().trim().min(1).max(MAX_TEXT_CHARS),
      target_milestones: z.number().int().min(1).max(MAX_MILESTONES).default(1),
    })
    .strict(),
  ld_publish: z
    .object({
      milestone: z.string().trim().min(1).max(300),
      summary: z.string().trim().min(1).max(MAX_TEXT_CHARS),
      artifacts: z.array(z.string().trim().min(1).max(1024)).max(MAX_ARTIFACTS).optional(),
    })
    .strict(),
  ld_status: z
    .object({
      drain_steering: z.boolean().default(false),
    })
    .strict(),
  ld_done: z
    .object({
      summary: z.string().trim().min(1).max(MAX_TEXT_CHARS),
      force: z.boolean().default(false),
    })
    .strict(),
} as const;

export type LiveDeliveryToolName = keyof typeof liveDeliveryInputSchemas;

export function isLiveDeliveryToolName(name: string): name is LiveDeliveryToolName {
  return Object.hasOwn(liveDeliveryInputSchemas, name);
}

export const LIVE_DELIVERY_TOOLS: readonly Tool[] = [
  {
    name: "ld_begin",
    title: "Begin live-delivery milestone session",
    description:
      "Start a live-delivery milestone session with a goal and target shippable milestone count.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", minLength: 1, maxLength: MAX_TEXT_CHARS, description: "Delivery goal." },
        target_milestones: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MILESTONES,
          default: 1,
          description: "Target count of shippable milestones before completion.",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "ld_publish",
    title: "Publish a shippable milestone",
    description:
      "Publish an incremental shippable milestone and drain any queued mid-task user steering feedback.",
    inputSchema: {
      type: "object",
      properties: {
        milestone: { type: "string", minLength: 1, maxLength: 300, description: "Milestone title." },
        summary: { type: "string", minLength: 1, maxLength: MAX_TEXT_CHARS, description: "Milestone summary." },
        artifacts: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_ARTIFACTS,
          description: "Optional artifact file paths produced in this milestone.",
        },
      },
      required: ["milestone", "summary"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "ld_status",
    title: "Read live-delivery session status",
    description:
      "Inspect published milestones, remaining milestone budget, and pending mid-task user steering count.",
    inputSchema: {
      type: "object",
      properties: {
        drain_steering: {
          type: "boolean",
          default: false,
          description: "When true, drain and return queued mid-task steering notes.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "ld_done",
    title: "Complete live-delivery session",
    description:
      "Finalize the live-delivery session; blocks premature completion if steering feedback or target milestones remain pending unless force is true.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", minLength: 1, maxLength: MAX_TEXT_CHARS, description: "Final delivery summary." },
        force: { type: "boolean", default: false, description: "Bypass remaining milestone/steering checks." },
      },
      required: ["summary"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export function runLiveDeliveryTool(
  name: LiveDeliveryToolName,
  input: unknown,
  tracker: LiveDeliverySessionTracker,
): ProjectToolResult {
  switch (name) {
    case "ld_begin": {
      const parsed = liveDeliveryInputSchemas.ld_begin.parse(input);
      return {
        value: tracker.begin({
          goal: parsed.goal,
          targetMilestones: parsed.target_milestones,
        }),
      };
    }
    case "ld_publish": {
      const parsed = liveDeliveryInputSchemas.ld_publish.parse(input);
      const outcome = tracker.publish({
        milestone: parsed.milestone,
        summary: parsed.summary,
        ...(parsed.artifacts ? { artifacts: parsed.artifacts } : {}),
      });
      return outcome.ok ? { value: outcome } : { error: outcome.error };
    }
    case "ld_status": {
      const parsed = liveDeliveryInputSchemas.ld_status.parse(input);
      return { value: tracker.status({ drainSteering: parsed.drain_steering }) };
    }
    case "ld_done": {
      const parsed = liveDeliveryInputSchemas.ld_done.parse(input);
      return { value: tracker.done({ summary: parsed.summary, force: parsed.force }) };
    }
  }
}
