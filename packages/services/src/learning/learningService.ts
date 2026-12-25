// Local Host implementation of guided study (specs/guided-study.md): the learner calibration and its
// delivery to open Study tasks through the output style owner.
import { randomUUID } from "node:crypto";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  LEARNER_CORRECTION_MAX_CHARS,
  learnerProfileInputSchema,
  withLearnerCorrection,
  withLearnerProfileInput,
  withoutLearnerCorrection,
} from "@orvlet/shared/learning";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import type { ILearningService, LearnerProfileChange, LearningTaskRef } from "./learning.js";
import type { LearnerProfileStore } from "./learnerProfileStore.js";
import type { DeckStore } from "./deckStore.js";
import { createDeckService, type DeckReminderPort } from "./deckService.js";
import { createPlanService } from "./planService.js";
import { createProjectImageReader } from "./projectImages.js";
import { createMapTileReader } from "./mapTiles.js";

export class LearningRequestError extends Error {}

/** Reads the task's recorded history on this Host (for "Remember my last message"). */
export type LearningTaskPort = Pick<IOrvletTaskService, "getTaskSnapshot">;

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u;

function requireLocalTask(ref: LearningTaskRef): { workspacePath: string; workspaceIdentity?: string; taskId: string } {
  if (!ref || typeof ref.workspacePath !== "string" || !ref.workspacePath.trim()) throw new LearningRequestError("A project is required.");
  if (typeof ref.taskId !== "string" || !TASK_ID.test(ref.taskId)) throw new LearningRequestError("A task is required.");
  const identity = typeof ref.workspaceIdentity === "string" ? ref.workspaceIdentity.trim() : "";
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))
    throw new LearningRequestError("Study corrections are available for local projects only.");
  return { workspacePath: ref.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}), taskId: ref.taskId };
}

export interface LearningServiceOptions {
  profiles: LearnerProfileStore;
  /** Re-sends the Study style to the open tasks that use it; resolves how many took it. */
  refreshStudyTasks?: () => Promise<number>;
  decks: DeckStore;
  /** The data root that holds `learning/plans/`. */
  plansRoot: () => string;
  /** The existing automation scheduler for deck practice reminders. */
  reminders?: DeckReminderPort;
  /** The task history owner of this Host; without it "Remember my last message" is refused. */
  tasks?: LearningTaskPort;
  now?: () => number;
}

export function createLearningService(options: LearningServiceOptions): ILearningService {
  const now = options.now ?? Date.now;
  const changed = async (profile: Awaited<ReturnType<LearnerProfileStore["read"]>>): Promise<LearnerProfileChange> => ({
    profile,
    path: options.profiles.path(),
    appliedToOpenTasks: options.refreshStudyTasks ? await options.refreshStudyTasks().catch(() => 0) : 0,
  });
  return {
    ...createDeckService({ decks: options.decks, ...(options.reminders ? { reminders: options.reminders } : {}), now }),
    ...createPlanService({ dataRoot: options.plansRoot, now }),
    ...createProjectImageReader(),
    ...pickMapTileMethods(createMapTileReader()),

    async getLearnerProfile() {
      return { profile: await options.profiles.read(), path: options.profiles.path() };
    },

    async saveLearnerProfile(input) {
      const parsed = learnerProfileInputSchema.safeParse(input);
      if (!parsed.success) throw new LearningRequestError("The calibration has an unknown choice or a goal longer than 300 characters.");
      return changed(await options.profiles.update((current) => withLearnerProfileInput(current, parsed.data, now())));
    },

    async addLearnerCorrection(params) {
      const text = typeof params?.text === "string" ? params.text : "";
      if (!text.trim() || text.length > 2_000) throw new LearningRequestError("A correction is 1 to 300 characters.");
      try {
        return changed(
          await options.profiles.update((current) => withLearnerCorrection(current, text, randomUUID().slice(0, 8), now())),
        );
      } catch (error) {
        if (error instanceof Error && error.name === "ZodError") throw new LearningRequestError("A correction is 1 to 300 characters.");
        throw error;
      }
    },

    async rememberLatestUtterance(rawRef) {
      const ref = requireLocalTask(rawRef);
      if (!options.tasks) throw new LearningRequestError("This Host cannot read task history.");
      const snapshot = await options.tasks.getTaskSnapshot({ ...ref, clientMode: "desktop-continuous" });
      if (!snapshot) throw new LearningRequestError("This task has no recorded history on its host.");
      // The accepted latest utterance: the last message the learner sent (typed or dictated), never an
      // earlier one, a timeline marker or anything the model wrote.
      const latest = [...snapshot.messages]
        .reverse()
        .find((message) => message.role === "user" && !message.syntheticTimeline && message.content.trim());
      if (!latest) throw new LearningRequestError("This task has no message from you yet.");
      const text = latest.content.replace(/[\s\p{Cc}]+/gu, " ").trim();
      if (text.length > LEARNER_CORRECTION_MAX_CHARS)
        throw new LearningRequestError("Your last message is longer than 300 characters. Add a shorter correction in Settings → Personalization.");
      const source = { taskId: ref.taskId, ...(latest.id ? { messageId: latest.id.slice(0, 200) } : {}), sentAt: Math.max(0, Math.trunc(latest.timestamp || 0)) };
      return changed(
        await options.profiles.update((current) => {
          const same = current?.corrections.some(
            (correction) =>
              correction.source?.taskId === source.taskId &&
              (source.messageId ? correction.source.messageId === source.messageId : correction.source.sentAt === source.sentAt),
          );
          if (same) throw new LearningRequestError("Your last message is already remembered.");
          return withLearnerCorrection(current, text, randomUUID().slice(0, 8), now(), source);
        }),
      );
    },

    async removeLearnerCorrection(params) {
      const id = typeof params?.id === "string" ? params.id : "";
      return changed(
        await options.profiles.update((current) => {
          if (!current || !current.corrections.some((correction) => correction.id === id))
            throw new LearningRequestError("That correction no longer exists.");
          return withoutLearnerCorrection(current, id, now());
        }),
      );
    },

    async resetLearnerProfile() {
      return changed(await options.profiles.update(() => null));
    },
  };
}

function pickMapTileMethods(reader: ReturnType<typeof createMapTileReader>): Pick<ILearningService, "describeMapTilePack" | "readMapTile"> {
  return { describeMapTilePack: reader.describeMapTilePack, readMapTile: reader.readMapTile };
}
