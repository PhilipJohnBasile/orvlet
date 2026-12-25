// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The learner's Local Host owns the guardian link (specs/guardian-learner-profiles.md): one private
// file `{dataRoot}/guardian/guardian.json`, changed under its lock and written atomically. A guardian
// request arrives through the LAN member relay with the guardian reference of the link; every rule
// is checked here, never in Main or the window.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LanMemberAnswer, LanMemberRequest } from "@orvlet/shared";
import {
  activePolicy,
  applyGuardianChange,
  describeControls,
  emptyGuardianFile,
  GUARDIAN_NAME_MAX,
  GUARDIAN_NOTICE_LIMIT,
  GUARDIAN_UNLINK_NOTICES,
  guardianFileSchema,
  guardianPolicyChangeSchema,
  undoGuardianChange,
  type GuardianFile,
  type GuardianNotice,
  type GuardianPolicy,
} from "@orvlet/shared/guardian-policy";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type { GuardianStateView, IGuardianService } from "./guardian.js";

const SCOPE = {
  canChange: [
    "Voice input and read aloud (allowed or off)",
    "Memory (allowed or off)",
    "Image generation (allowed or off)",
    "Study mode (optional or required)",
    "Quiet hours, when Orvlet does not start answers",
  ],
  neverSees: [
    "Your conversations, prompts or answers",
    "What memory holds",
    "Your files, projects or other settings",
    "When or how often you use Orvlet",
  ],
};

export interface GuardianHost extends IGuardianService {
  /** The policy that applies now and the guardian's name, read from the file for every run admission. */
  admissionPolicy(): Promise<{ policy: GuardianPolicy; guardianName: string } | null>;
}

const unlinkBody = z.object({}).passthrough();
const undoBody = z.object({ expectedRevision: z.number().int().nonnegative() }).strict();
const nameSchema = z.string().trim().min(1).max(GUARDIAN_NAME_MAX);

class GuardianRequestError extends Error {}

export function createGuardianService(options: { dataRoot: () => string; now?: () => number }): GuardianHost {
  const now = options.now ?? Date.now;
  const path = () => join(options.dataRoot(), "guardian", "guardian.json");

  const read = async (): Promise<GuardianFile> => {
    let text: string;
    try {
      text = await readFile(path(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyGuardianFile();
      throw error;
    }
    const parsed = guardianFileSchema.safeParse(JSON.parse(text));
    // A damaged file fails closed: no run is admitted until it is repaired (it is never overwritten).
    if (!parsed.success) throw new Error("The guardian link file on this Mac is damaged; Orvlet will not guess its policy.");
    return parsed.data;
  };
  const write = (file: GuardianFile) => atomicWritePrivateTextFile(path(), `${JSON.stringify(guardianFileSchema.parse(file), null, 2)}\n`);
  const change = <T>(edit: (file: GuardianFile) => { file: GuardianFile; result: T }): Promise<T> =>
    withFileLock(path(), async () => {
      const current = await read();
      const { file, result } = edit(current);
      if (file !== current) await write(file);
      return result;
    });

  const refOf = (file: GuardianFile) => (file.enrollment && file.enrollment.status !== "unlinked" ? `guardian:${file.enrollment.id}` : null);
  const notice = (kind: GuardianNotice["kind"], text: string, delivery: GuardianNotice["delivery"]): GuardianNotice => ({
    id: randomUUID(),
    at: now(),
    kind,
    text,
    delivery,
  });
  const withNotice = (file: GuardianFile, entry: GuardianNotice): GuardianFile => ({ ...file, notices: [...file.notices, entry].slice(-GUARDIAN_NOTICE_LIMIT) });

  const view = (file: GuardianFile): GuardianStateView => ({
    enrollment: file.enrollment,
    active: activePolicy(file),
    policy: file.policy,
    lines: describeControls(file.policy),
    notices: file.notices,
    guardianRef: refOf(file),
    scope: SCOPE,
  });

  /** What the guardian's client sees: the link, the policy and notices meant for the guardian. */
  const guardianView = (file: GuardianFile) => ({
    learnerName: file.enrollment?.learnerName ?? "",
    guardianName: file.enrollment?.guardianName ?? "",
    status: file.enrollment?.status ?? "unlinked",
    unlinkNotice: file.enrollment?.unlinkNotice ?? "silent",
    policy: file.policy,
    lines: describeControls(file.policy),
    canUndo: file.history.length > 0,
    scope: SCOPE,
    notices: file.notices.filter((entry) => entry.delivery !== "learnerOnly").map(({ id, at, kind, text }) => ({ id, at, kind, text })),
  });

  const reset = (file: GuardianFile): GuardianFile => ({
    ...file,
    policy: { ...emptyGuardianFile().policy, revision: file.policy.revision + 1, setAt: now() },
    history: [],
  });

  const service: GuardianHost = {
    getState: async () => view(await read()),

    createLink: ({ learnerName, guardianName, unlinkNotice }) =>
      change((file) => {
        const learner = nameSchema.safeParse(learnerName);
        const guardian = nameSchema.safeParse(guardianName);
        if (!learner.success || !guardian.success) throw new GuardianRequestError("Enter both names (at most 60 characters).");
        if (!GUARDIAN_UNLINK_NOTICES.includes(unlinkNotice)) throw new GuardianRequestError("Choose whether your guardian is told when the link ends.");
        if (file.enrollment && file.enrollment.status !== "unlinked") throw new GuardianRequestError("This Mac already has a guardian link. End it first.");
        const next: GuardianFile = {
          ...reset(file),
          enrollment: {
            id: randomBytes(9).toString("base64url"),
            learnerName: learner.data,
            guardianName: guardian.data,
            status: "invited",
            createdAt: now(),
            unlinkNotice,
          },
        };
        return { file: next, result: view(next) };
      }),

    unlink: () =>
      change((file) => {
        const ref = refOf(file);
        if (!file.enrollment || !ref) return { file, result: { state: view(file), revoke: [], notify: [] } };
        const tell = file.enrollment.status === "linked" && file.enrollment.unlinkNotice === "notify";
        let next: GuardianFile = reset({
          ...file,
          enrollment: { ...file.enrollment, status: "unlinked", unlinkedAt: now(), unlinkedBy: "learner" },
        });
        next = withNotice(
          next,
          notice(
            "unlinked",
            `${file.enrollment.learnerName} ended the guardian link. The controls no longer apply.`,
            tell ? "pending" : "learnerOnly",
          ),
        );
        // A notifying link keeps the guardian's connection until they read the notice; a silent one ends it now.
        return { file: next, result: { state: view(next), revoke: tell ? [] : [ref], notify: tell ? [ref] : [] } };
      }),

    handleMember: async (request) => {
      try {
        return await handleGuardian(request);
      } catch (error) {
        if (error instanceof GuardianRequestError) return { status: 409, body: { error: error.message } };
        throw error;
      }
    },

    admissionPolicy: async () => {
      const file = await read();
      const policy = activePolicy(file);
      return policy && file.enrollment ? { policy, guardianName: file.enrollment.guardianName } : null;
    },
  };

  async function handleGuardian(request: LanMemberRequest): Promise<LanMemberAnswer> {
    const route = `${request.method} ${request.route}`;
    const ownRef = async () => {
      const file = await read();
      // A reference of an earlier, ended link is not this link's guardian.
      const enrollmentId = request.memberRef.startsWith("guardian:") ? request.memberRef.slice("guardian:".length) : "";
      if (!file.enrollment || file.enrollment.id !== enrollmentId) return null;
      return file;
    };
    const current = await ownRef();
    if (!current) return { status: 401, body: { error: "This guardian link no longer exists." }, revoke: [request.memberRef] };

    if (route === "GET view") {
      // Reading the view delivers pending notices; the learner sees that they were delivered.
      const delivered = await change((file) => {
        if (!file.notices.some((entry) => entry.delivery === "pending")) return { file, result: file };
        const next = { ...file, notices: file.notices.map((entry) => (entry.delivery === "pending" ? { ...entry, delivery: "delivered" as const } : entry)) };
        return { file: next, result: next };
      });
      return { status: 200, body: guardianView(delivered) };
    }
    if (route === "POST accept") {
      return change<LanMemberAnswer>((file) => {
        if (file.enrollment?.status !== "invited") return { file, result: { status: 409, body: { error: "This link is not waiting for you." } } };
        const next = withNotice(
          { ...file, enrollment: { ...file.enrollment, status: "linked", linkedAt: now() } },
          notice("policyChanged", `${file.enrollment.guardianName} accepted the guardian link.`, "learnerOnly"),
        );
        return { file: next, result: { status: 200, body: guardianView(next) } };
      });
    }
    if (route === "POST policy" || route === "POST policy/undo") {
      const parsed = route === "POST policy" ? guardianPolicyChangeSchema.safeParse(request.body) : undoBody.safeParse(request.body);
      if (!parsed.success) return { status: 400, body: { error: "That policy is not valid." } };
      return change<LanMemberAnswer>((file) => {
        const result =
          route === "POST policy"
            ? applyGuardianChange(file, parsed.data as z.infer<typeof guardianPolicyChangeSchema>, now())
            : undoGuardianChange(file, (parsed.data as { expectedRevision: number }).expectedRevision, now());
        if (!result.ok) return { file, result: { status: 409, body: { error: result.reason } } };
        const next = withNotice(
          result.file,
          notice(
            route === "POST policy" ? "policyChanged" : "policyUndone",
            `${file.enrollment!.guardianName} ${route === "POST policy" ? "changed" : "undid a change to"} the controls: ${describeControls(result.file.policy).join(" ")}`,
            "learnerOnly",
          ),
        );
        return { file: next, result: { status: 200, body: guardianView(next) } };
      });
    }
    if (route === "POST unlink") {
      if (!unlinkBody.safeParse(request.body ?? {}).success) return { status: 400, body: { error: "Bad request." } };
      return change<LanMemberAnswer>((file) => {
        if (!file.enrollment || file.enrollment.status === "unlinked") return { file, result: { status: 409, body: { error: "The link already ended." } } };
        let next = reset({ ...file, enrollment: { ...file.enrollment, status: "unlinked", unlinkedAt: now(), unlinkedBy: "guardian" } });
        next = withNotice(next, notice("unlinked", `${file.enrollment.guardianName} ended the guardian link. The controls no longer apply.`, "learnerOnly"));
        return { file: next, result: { status: 200, body: guardianView(next), revoke: [request.memberRef] } };
      });
    }
    if (route === "POST leave") {
      // After reading an unlink notice the guardian's client leaves; access ends.
      return { status: 200, body: { ok: true }, revoke: [request.memberRef] };
    }
    if (current.enrollment?.status === "unlinked") return { status: 410, body: { error: "The link ended." } };
    return { status: 404, body: { error: "Not found." } };
  }

  return service;
}
