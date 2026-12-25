// The learner calibration file (specs/guided-study.md): `{dataRoot}/learning/learner-profile-v1.json`,
// private, written atomically under the shared file lock. An unreadable file is preserved, never reset.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { learnerProfileSchema, type LearnerProfile } from "@orvlet/shared/learning";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";

export interface LearnerProfileStore {
  readonly path: () => string;
  read(): Promise<LearnerProfile | null>;
  /** Reads, changes and writes under the file lock; `null` from `change` deletes the file. */
  update(change: (current: LearnerProfile | null) => LearnerProfile | null): Promise<LearnerProfile | null>;
}

async function readProfile(path: string): Promise<LearnerProfile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("The learner calibration could not be read.", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error("The learner calibration is not valid JSON; the original file was preserved.", { cause: error });
  }
  const parsed = learnerProfileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The learner calibration format is unsupported; the original file was preserved.");
  return parsed.data;
}

export function createLearnerProfileStore(dataRoot: () => string): LearnerProfileStore {
  const path = () => join(dataRoot(), "learning", "learner-profile-v1.json");
  return {
    path,
    read: () => readProfile(path()),
    async update(change) {
      const file = path();
      return withFileLock(file, async () => {
        const next = change(await readProfile(file));
        if (next === null) await rm(file, { force: true });
        else await atomicWritePrivateTextFile(file, `${JSON.stringify(learnerProfileSchema.parse(next), null, 2)}\n`);
        return next;
      });
    },
  };
}
