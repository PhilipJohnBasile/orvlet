// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Runtime-validated messages of the LAN member relay (specs/lan-member-relay.md). Main runs one
// pinned HTTPS listener per feature, admits a person with a single-use code bound to a member
// reference the owning Local Host chose, and relays every authenticated request to the window that
// started it. Main authenticates; the Local Host service authorizes and owns all state.
import { z } from "zod";
import { COLLAB_MAX_NAME_CHARS } from "./collab.js";
import type { RemoteControlInterfaceOption } from "./remoteControl.js";

export const LAN_RELAY_FEATURES = ["guardian", "lesson"] as const;
export const lanRelayFeatureSchema = z.enum(LAN_RELAY_FEATURES);
export type LanRelayFeature = z.infer<typeof lanRelayFeatureSchema>;

export const LAN_RELAY_DEFAULT_PORTS: Record<LanRelayFeature, number> = { guardian: 47_834, lesson: 47_835 };
export const LAN_RELAY_MAX_MEMBERS = 40;
export const LAN_RELAY_MAX_CODES = 40;
export const LAN_RELAY_CODE_TTL_MS = 30 * 60_000;
export const LAN_RELAY_REQUEST_TIMEOUT_MS = 20_000;
export const LAN_RELAY_MAX_BODY_BYTES = 64 * 1024;

/** A member reference the Local Host chose ("guardian:<enrollment>", "roster:<entry>"). */
export const lanRelayRefSchema = z.string().regex(/^[a-z]+:[A-Za-z0-9_-]{1,80}$/u);
const routeSchema = z.string().regex(/^[a-z][a-z0-9/-]{0,63}$/u);

export const lanRelayStartRequestSchema = z
  .object({
    feature: lanRelayFeatureSchema,
    address: z.string().trim().min(1).max(64),
    port: z.number().int().min(1024).max(65_535),
  })
  .strict();
export type LanRelayStartRequest = z.infer<typeof lanRelayStartRequestSchema>;

export const lanRelayIssueCodeRequestSchema = z
  .object({ feature: lanRelayFeatureSchema, ref: lanRelayRefSchema, label: z.string().trim().min(1).max(COLLAB_MAX_NAME_CHARS) })
  .strict();
export type LanRelayIssueCodeRequest = z.infer<typeof lanRelayIssueCodeRequestSchema>;

export const lanRelayRevokeRequestSchema = z.object({ feature: lanRelayFeatureSchema, refs: z.array(lanRelayRefSchema).max(LAN_RELAY_MAX_MEMBERS) }).strict();
export type LanRelayRevokeRequest = z.infer<typeof lanRelayRevokeRequestSchema>;

export const lanRelayNotifyRequestSchema = z
  .object({ feature: lanRelayFeatureSchema, refs: z.array(lanRelayRefSchema).max(LAN_RELAY_MAX_MEMBERS) })
  .strict();
export type LanRelayNotifyRequest = z.infer<typeof lanRelayNotifyRequestSchema>;

/** Main → owning window: one authenticated member request. */
export const lanRelayRequestSchema = z
  .object({
    requestId: z.string().min(1).max(64),
    feature: lanRelayFeatureSchema,
    memberRef: lanRelayRefSchema,
    memberName: z.string().min(1).max(COLLAB_MAX_NAME_CHARS),
    route: routeSchema,
    method: z.enum(["GET", "POST"]),
    query: z.record(z.string().max(64), z.string().max(512)),
    body: z.unknown().optional(),
  })
  .strict();
export type LanRelayRequest = z.infer<typeof lanRelayRequestSchema>;

/** Owning window → Main: the Local Host's answer, plus relay effects it asked for. */
export const lanRelayResultSchema = z
  .object({
    requestId: z.string().min(1).max(64),
    status: z.number().int().min(200).max(599),
    body: z.unknown(),
    /** Members whose view changed: wakes their `events` long poll. */
    notify: z.array(lanRelayRefSchema).max(LAN_RELAY_MAX_MEMBERS).optional(),
    /** Members whose access ended: their tokens stop working at once. */
    revoke: z.array(lanRelayRefSchema).max(LAN_RELAY_MAX_MEMBERS).optional(),
  })
  .strict();
export type LanRelayResult = z.infer<typeof lanRelayResultSchema>;

/** What the Local Host answers a relayed request with (the window forwards it unchanged). */
export interface LanMemberAnswer {
  status: number;
  body: unknown;
  notify?: string[];
  revoke?: string[];
}

/** What the Local Host receives for a relayed request. */
export interface LanMemberRequest {
  memberRef: string;
  memberName: string;
  route: string;
  method: "GET" | "POST";
  query: Record<string, string>;
  body?: unknown;
}

export interface LanRelayCodeView {
  ref: string;
  label: string;
  code: string;
  expiresAt: number;
}

export interface LanRelayMemberView {
  ref: string;
  name: string;
  joinedAt: number;
}

export interface LanRelaySessionView {
  feature: LanRelayFeature;
  url: string;
  fingerprint: string;
  startedAt: number;
  ownedHere: boolean;
  codes: LanRelayCodeView[];
  members: LanRelayMemberView[];
}

export interface LanRelayState {
  interfaces: RemoteControlInterfaceOption[];
  sessions: LanRelaySessionView[];
  error: string | null;
}

/** The invitation text a member pastes: the page URL with the pinned fingerprint and the code. */
export function formatLanRelayInvitation(url: string, fingerprint: string, code: string): string {
  return `${url}#fp=${fingerprint}&code=${code}`;
}
