// Enrolled cross-channel continuity with acknowledged handoff (specs/messaging-channel-handoff-row1524.md).
// Main-side registry on the row-1373 /link substrate: enrollment records, permission-filtered
// retained context, and a handoff state machine that completes only on acknowledgment. Persisted
// as one 0600 JSON file so an awaiting handoff survives restart. Electron-free.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { AgentContextLinkCodes } from "./agentContextLink.row1373.js";

export type ChannelHandoffRole = "participant" | "human-destination";
export type ChannelContextPermission = "none" | "reviewed-only";
export type ChannelHandoffStatus = "awaiting-acknowledgment" | "acknowledged";

const conversationSchema = z.object({ taskId: z.string().min(1).max(128), workspace: z.string().min(1).max(4096) }).strict();
export type VerifiedConversation = z.infer<typeof conversationSchema>;

const enrollmentSchema = z.object({
  id: z.string().min(1).max(128),
  channelId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(512),
  role: z.enum(["participant", "human-destination"]),
  conversation: conversationSchema,
  contextPermission: z.enum(["none", "reviewed-only"]),
  enrolledAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
}).strict();
export type ChannelEnrollment = z.infer<typeof enrollmentSchema>;

const retainedSchema = z.object({
  id: z.string().min(1).max(128),
  conversation: conversationSchema,
  sourceEnrollmentId: z.string().min(1).max(128),
  text: z.string().min(1).max(64_000),
  recordedAt: z.number().int().nonnegative(),
}).strict();
export type RetainedChannelContext = z.infer<typeof retainedSchema>;

const handoffSchema = z.object({
  id: z.string().min(1).max(128),
  conversation: conversationSchema,
  destinationEnrollmentId: z.string().min(1).max(128),
  packageText: z.string().min(1).max(64_000),
  packageHash: z.string().min(1),
  ackTokenHash: z.string().min(1),
  status: z.enum(["awaiting-acknowledgment", "acknowledged"]),
  createdAt: z.number().int().nonnegative(),
  deliveredAt: z.number().int().nonnegative().nullable(),
  acknowledgedAt: z.number().int().nonnegative().nullable(),
}).strict();
export type ChannelHandoff = Omit<z.infer<typeof handoffSchema>, "ackTokenHash">;

const outcomeSchema = z.object({
  id: z.string().min(1).max(128),
  at: z.number().int().nonnegative(),
  kind: z.enum(["enrolled", "enrollment-revoked", "joined", "refused", "handoff-delivered", "handoff-acknowledged"]),
  handoffId: z.string().max(128).nullable(),
  enrollmentId: z.string().max(128).nullable(),
  detail: z.string().max(512),
}).strict();
export type ChannelHandoffOutcome = z.infer<typeof outcomeSchema>;

const refusalSchema = z.object({
  id: z.string().min(1).max(128),
  at: z.number().int().nonnegative(),
  action: z.enum(["enroll", "link", "retain", "handoff", "acknowledge"]),
  channelId: z.string().max(128),
  chatId: z.string().max(512),
  reason: z.string().max(512),
}).strict();
export type ChannelHandoffRefusal = z.infer<typeof refusalSchema>;

const stateSchema = z.object({
  enrollments: z.array(enrollmentSchema).max(512),
  retained: z.array(retainedSchema).max(1024),
  handoffs: z.array(handoffSchema).max(512),
  outcomes: z.array(outcomeSchema).max(2048),
  refusals: z.array(refusalSchema).max(2048),
}).strict();
type HandoffState = z.infer<typeof stateSchema>;
type StoredHandoff = z.infer<typeof handoffSchema>;
const fileSchema = z.object({ version: z.literal(1), state: stateSchema }).strict();

const hash = (text: string): string => createHash("sha256").update(text).digest("base64url");
const sameConversation = (a: VerifiedConversation, b: VerifiedConversation): boolean => a.taskId === b.taskId && a.workspace === b.workspace;

export interface ChannelHandoffEnvelope {
  handoffId: string;
  ackToken: string;
  /** Exactly the reviewed context package given to `triggerHandoff`. */
  packageText: string;
  conversation: VerifiedConversation;
}
export type ChannelHandoffDeliver = (destination: ChannelEnrollment, envelope: ChannelHandoffEnvelope) => Promise<void>;

export class ChannelHandoffRegistry {
  private state: HandoffState = { enrollments: [], retained: [], handoffs: [], outcomes: [], refusals: [] };
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly filePath: string, options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    let raw: string;
    try { raw = await readFile(this.filePath, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.loaded = true; return; }
      throw error;
    }
    this.state = fileSchema.parse(JSON.parse(raw)).state;
    this.loaded = true;
  }

  async enroll(input: { channelId: string; chatId: string; role: ChannelHandoffRole; conversation: VerifiedConversation; contextPermission: ChannelContextPermission; allowlisted: boolean }): Promise<ChannelEnrollment> {
    this.requireLoaded();
    if (!input.allowlisted) {
      await this.refuse("enroll", input.channelId, input.chatId, "The chat sender is not on the channel allowlist.");
      throw new Error("Only an allowlisted chat can be enrolled.");
    }
    const existing = this.activeEnrollment(input.channelId, input.chatId);
    if (existing && sameConversation(existing.conversation, input.conversation) && existing.role === input.role) return existing;
    const enrollment: ChannelEnrollment = {
      id: randomUUID(), channelId: input.channelId, chatId: input.chatId, role: input.role,
      conversation: input.conversation, contextPermission: input.contextPermission,
      enrolledAt: this.now(), revokedAt: null,
    };
    enrollmentSchema.parse(enrollment);
    this.state.enrollments.push(enrollment);
    this.outcome("enrolled", enrollment.id, null, `Enrolled a ${input.role} chat with context permission "${input.contextPermission}".`);
    await this.save();
    return enrollment;
  }

  async revokeEnrollment(enrollmentId: string): Promise<void> {
    const enrollment = this.state.enrollments.find((e) => e.id === enrollmentId && e.revokedAt === null);
    if (!enrollment) throw new Error("That enrollment is not active.");
    enrollment.revokedAt = this.now();
    this.outcome("enrollment-revoked", enrollment.id, null, "Revoked a channel enrollment.");
    await this.save();
  }

  activeEnrollment(channelId: string, chatId: string): ChannelEnrollment | null {
    return this.state.enrollments.find((e) => e.channelId === channelId && e.chatId === chatId && e.revokedAt === null) ?? null;
  }
  listEnrollments(): ChannelEnrollment[] { return [...this.state.enrollments]; }
  listOutcomes(): ChannelHandoffOutcome[] { return [...this.state.outcomes]; }
  listRefusals(): ChannelHandoffRefusal[] { return [...this.state.refusals]; }
  listHandoffs(): ChannelHandoff[] { return this.state.handoffs.map((h) => this.publicHandoff(h)); }
  handoff(handoffId: string): ChannelHandoff | null {
    const found = this.state.handoffs.find((h) => h.id === handoffId);
    return found ? this.publicHandoff(found) : null;
  }
  /** An unacknowledged handoff is never reported as completed. */
  isHandoffCompleted(handoffId: string): boolean {
    return this.state.handoffs.find((h) => h.id === handoffId)?.status === "acknowledged";
  }

  async joinViaLinkCode(input: { channelId: string; chatId: string; allowlisted: boolean; code: string; linkCodes: AgentContextLinkCodes }): Promise<{ enrollment: ChannelEnrollment; conversation: VerifiedConversation }> {
    this.requireLoaded();
    const enrollment = this.activeEnrollment(input.channelId, input.chatId);
    if (!input.allowlisted || !enrollment) {
      await this.refuse("link", input.channelId, input.chatId, !input.allowlisted ? "The chat sender is not on the channel allowlist." : "The chat is not enrolled in a verified conversation.");
      throw new Error("Only an enrolled, allowlisted chat can join with a link code.");
    }
    const target = input.linkCodes.consume(input.code);
    if (!target) {
      await this.refuse("link", input.channelId, input.chatId, "That link code is invalid or expired.");
      throw new Error("That link code is invalid or expired.");
    }
    if (!sameConversation(enrollment.conversation, target)) {
      await this.refuse("link", input.channelId, input.chatId, "The link code names a different conversation than the enrollment.");
      throw new Error("That link code names a different conversation than this chat is enrolled in.");
    }
    this.outcome("joined", enrollment.id, null, "An enrolled chat joined its verified conversation with a link code.");
    await this.save();
    return { enrollment, conversation: enrollment.conversation };
  }

  async recordRetainedContext(input: { channelId: string; chatId: string; text: string; reviewed: boolean }): Promise<{ retained: boolean; reason?: string }> {
    this.requireLoaded();
    const enrollment = this.activeEnrollment(input.channelId, input.chatId);
    if (!enrollment) { await this.refuse("retain", input.channelId, input.chatId, "The chat is not enrolled."); return { retained: false, reason: "not-enrolled" }; }
    if (!input.reviewed) return { retained: false, reason: "not-reviewed" };
    if (enrollment.contextPermission !== "reviewed-only") return { retained: false, reason: "permission-none" };
    this.state.retained = [...this.state.retained, {
      id: randomUUID(), conversation: enrollment.conversation, sourceEnrollmentId: enrollment.id,
      text: input.text.slice(0, 64_000), recordedAt: this.now(),
    }].slice(-1024);
    await this.save();
    return { retained: true };
  }

  retainedContextFor(input: { channelId: string; chatId: string }): RetainedChannelContext[] {
    const enrollment = this.activeEnrollment(input.channelId, input.chatId);
    if (!enrollment || enrollment.contextPermission !== "reviewed-only") return [];
    return this.state.retained.filter((entry) => sameConversation(entry.conversation, enrollment.conversation));
  }

  async triggerHandoff(input: { conversation: VerifiedConversation; destinationEnrollmentId: string; reviewedPackage: string; deliver: ChannelHandoffDeliver }): Promise<ChannelHandoff> {
    this.requireLoaded();
    const destination = this.state.enrollments.find((e) => e.id === input.destinationEnrollmentId && e.revokedAt === null);
    if (!destination || destination.role !== "human-destination" || !sameConversation(destination.conversation, input.conversation)) {
      await this.refuse("handoff", destination?.channelId ?? "", destination?.chatId ?? "", "The handoff destination is not an enrolled human destination for this conversation.");
      throw new Error("The handoff destination is not an enrolled human destination for this conversation.");
    }
    if (!input.reviewedPackage.trim()) throw new Error("The reviewed context package is empty.");
    const ackToken = `orvlet-handoff-ack-${randomBytes(24).toString("base64url")}`;
    const handoff: StoredHandoff = {
      id: randomUUID(), conversation: input.conversation, destinationEnrollmentId: destination.id,
      packageText: input.reviewedPackage, packageHash: hash(input.reviewedPackage), ackTokenHash: hash(ackToken),
      status: "awaiting-acknowledgment", createdAt: this.now(), deliveredAt: null, acknowledgedAt: null,
    };
    this.state.handoffs.push(handoff);
    await this.save();
    await input.deliver(destination, { handoffId: handoff.id, ackToken, packageText: input.reviewedPackage, conversation: input.conversation });
    handoff.deliveredAt = this.now();
    this.outcome("handoff-delivered", destination.id, handoff.id, "Delivered the reviewed context package; awaiting acknowledgment.");
    await this.save();
    return this.publicHandoff(handoff);
  }

  async acknowledge(input: { handoffId: string; ackToken: string; enrollmentId: string }): Promise<ChannelHandoff> {
    this.requireLoaded();
    const handoff = this.state.handoffs.find((h) => h.id === input.handoffId);
    if (!handoff) throw new Error("That handoff does not exist.");
    if (handoff.status === "acknowledged") return this.publicHandoff(handoff);
    if (handoff.destinationEnrollmentId !== input.enrollmentId || handoff.ackTokenHash !== hash(input.ackToken.trim())) {
      const destination = this.state.enrollments.find((e) => e.id === handoff.destinationEnrollmentId);
      await this.refuse("acknowledge", destination?.channelId ?? "", destination?.chatId ?? "", "The acknowledgment token or destination did not match.");
      throw new Error("That acknowledgment does not match this handoff.");
    }
    handoff.status = "acknowledged";
    handoff.acknowledgedAt = this.now();
    this.outcome("handoff-acknowledged", handoff.destinationEnrollmentId, handoff.id, "The enrolled human destination acknowledged the handoff.");
    await this.save();
    return this.publicHandoff(handoff);
  }

  private publicHandoff(handoff: StoredHandoff): ChannelHandoff {
    const { ackTokenHash: _hidden, ...rest } = handoff;
    return rest;
  }
  private outcome(kind: ChannelHandoffOutcome["kind"], enrollmentId: string | null, handoffId: string | null, detail: string): void {
    this.state.outcomes = [...this.state.outcomes, { id: randomUUID(), at: this.now(), kind, handoffId, enrollmentId, detail }].slice(-2048);
  }
  private async refuse(action: ChannelHandoffRefusal["action"], channelId: string, chatId: string, reason: string): Promise<void> {
    this.state.refusals = [...this.state.refusals, { id: randomUUID(), at: this.now(), action, channelId, chatId, reason }].slice(-2048);
    this.outcome("refused", null, null, reason);
    await this.save();
  }
  private requireLoaded(): void { if (!this.loaded) throw new Error("The channel handoff registry has not been loaded."); }

  private save(): Promise<void> {
    const snapshot = JSON.stringify(fileSchema.parse({ version: 1, state: this.state }), null, 2);
    const run = async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${snapshot}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.filePath);
      } catch (error) { await rm(temporary, { force: true }).catch(() => undefined); throw error; }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
