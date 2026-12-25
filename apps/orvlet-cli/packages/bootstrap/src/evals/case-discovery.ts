// Evaluation case discovery (specs/evaluations.md, "Case files").
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  evaluationCaseListFileSchema,
  evaluationCaseSchema,
  type EvaluationCaseEntry,
  type EvaluationFileProblem,
} from "@orvlet/shared/evaluations";

export const EVALUATION_CASE_DIRECTORIES = ["evals", join(".orvlet", "evals")] as const;

const CASE_FILE_PATTERN = /\.ya?ml$/iu;

export interface EvaluationCaseDiscovery {
  cases: EvaluationCaseEntry[];
  problems: EvaluationFileProblem[];
}

function formatIssues(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/** Parses one case file's text; `file` is the project-relative path used in messages. */
export function parseEvaluationCaseFile(
  text: string,
  file: string,
): { cases: EvaluationCaseEntry[]; problem?: EvaluationFileProblem } {
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (error) {
    return {
      cases: [],
      problem: { file, message: `Not valid YAML: ${error instanceof Error ? error.message : String(error)}` },
    };
  }
  // Validate against the shape the file declares, so messages name the offending field.
  const multi = typeof data === "object" && data !== null && "cases" in data;
  const parsed = multi
    ? evaluationCaseListFileSchema.safeParse(data)
    : evaluationCaseSchema.safeParse(data);
  if (!parsed.success) {
    return { cases: [], problem: { file, message: formatIssues(parsed.error) } };
  }
  const cases = "cases" in parsed.data ? parsed.data.cases : [parsed.data];
  return { cases: cases.map((entry) => ({ ...entry, file })) };
}

/** All cases of a project, in file then declaration order; duplicate names are reported and skipped. */
export async function discoverEvaluationCases(projectRoot: string): Promise<EvaluationCaseDiscovery> {
  const cases: EvaluationCaseEntry[] = [];
  const problems: EvaluationFileProblem[] = [];
  const seen = new Map<string, string>();
  for (const directory of EVALUATION_CASE_DIRECTORIES) {
    let names: string[];
    try {
      names = (await readdir(join(projectRoot, directory))).filter((name) => CASE_FILE_PATTERN.test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      problems.push({ file: directory, message: `Cannot read the folder: ${(error as Error).message}` });
      continue;
    }
    for (const name of names.sort()) {
      const file = join(directory, name);
      let text: string;
      try {
        text = await readFile(join(projectRoot, file), "utf8");
      } catch (error) {
        problems.push({ file, message: `Cannot read the file: ${(error as Error).message}` });
        continue;
      }
      const parsed = parseEvaluationCaseFile(text, file);
      if (parsed.problem) problems.push(parsed.problem);
      for (const entry of parsed.cases) {
        const first = seen.get(entry.name);
        if (first) {
          problems.push({ file, message: `Case "${entry.name}" is already defined in ${first}; this one is skipped.` });
          continue;
        }
        seen.set(entry.name, file);
        cases.push(entry);
      }
    }
  }
  return { cases, problems };
}
