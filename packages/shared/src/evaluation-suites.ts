/**
 * Benchmark suites Orvlet can add to a project as ordinary evaluation case files
 * (specs/evaluations.md, "Benchmark suites"). Pure data and a small YAML writer for it.
 *
 * The AIME-style problems are original, written for Orvlet (not taken from AIME papers); their
 * answers were computed by brute force when they were written.
 */
import type { EvaluationAssertion } from "./evaluations.js";

export interface EvaluationSuiteCase {
  name: string;
  prompt: string;
  timeout: number;
  assertions: EvaluationAssertion[];
}

export interface EvaluationSuite {
  id: "aime-style" | "agentic-tools";
  title: string;
  description: string;
  cases: EvaluationSuiteCase[];
}

const ANSWER_INSTRUCTIONS =
  "Solve the problem below. When you are done, create the file answer.txt in the project root containing only the final answer, an integer from 0 to 999, with no other text.";

function aime(name: string, problem: string, answer: number): EvaluationSuiteCase {
  return {
    name: `aime-style ${name}`,
    prompt: `${ANSWER_INSTRUCTIONS}\n\nProblem: ${problem}`,
    timeout: 600,
    assertions: [{ type: "fileContains", path: "answer.txt", pattern: `^\\s*0*${answer}\\s*$` }],
  };
}

export const AIME_STYLE_SUITE: EvaluationSuite = {
  id: "aime-style",
  title: "AIME-style math",
  description: "10 original competition-style problems with integer answers from 0 to 999.",
  cases: [
    aime("01 multiples", "How many positive integers n with n ≤ 1000 are divisible by 3 or by 5 but not by 7?", 401),
    aime("02 divisor sum", "Find the sum of all positive divisors of 180.", 546),
    aime("03 power remainder", "Find the remainder when 3^100 is divided by 1000.", 1),
    aime("04 ordered pairs", "How many ordered pairs (a, b) of positive integers satisfy a · b = 720?", 30),
    aime("05 lattice points", "How many points (x, y) with integer coordinates satisfy x² + y² ≤ 100?", 317),
    aime("06 trailing zeros", "Find the smallest positive integer n such that the decimal representation of n! ends in exactly 25 zeros.", 105),
    aime("07 subset sums", "How many subsets of {1, 2, 3, …, 10}, including the empty set, have a sum of elements divisible by 5?", 208),
    aime("08 quadratic residues", "Find the sum of all integers k with 1 ≤ k ≤ 50 such that k² + 1 is divisible by 5.", 500),
    aime("09 fibonacci", "Let a₁ = a₂ = 1 and aₙ = aₙ₋₁ + aₙ₋₂ for n ≥ 3. Find the remainder when a₁₀₀ is divided by 1000.", 75),
    aime("10 powers", "How many positive integers less than 1000 are perfect squares or perfect cubes (or both)?", 37),
  ],
};

export const AGENTIC_TOOLS_SUITE: EvaluationSuite = {
  id: "agentic-tools",
  title: "Agentic tool use",
  description: "6 multi-step tasks that need several tool calls: create, search, edit and compute from files.",
  cases: [
    {
      name: "agentic-tools 01 create files",
      prompt:
        "Create three files: bench/one.txt containing exactly alpha, bench/two.txt containing exactly beta, and bench/three.txt containing exactly gamma.",
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/one.txt", pattern: "^\\s*alpha\\s*$" },
        { type: "fileContains", path: "bench/two.txt", pattern: "^\\s*beta\\s*$" },
        { type: "fileContains", path: "bench/three.txt", pattern: "^\\s*gamma\\s*$" },
      ],
    },
    {
      name: "agentic-tools 02 search",
      prompt:
        "Create four files in bench/notes/: a.md containing red, b.md containing green, c.md containing the needle is here, and d.md containing blue. Then search bench/notes/ for the word needle and write only the name of the file that contains it (for example x.md) to bench/found.txt.",
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/notes/c.md", text: "needle" },
        { type: "fileContains", path: "bench/found.txt", pattern: "^\\s*c\\.md\\s*$" },
      ],
    },
    {
      name: "agentic-tools 03 edit in place",
      prompt:
        'Create bench/config.json with the content {"name": "demo", "port": 8080, "debug": false}. Then edit that file in place so that port is 9090 and debug is true, keeping name unchanged.',
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/config.json", pattern: '"port"\\s*:\\s*9090' },
        { type: "fileContains", path: "bench/config.json", pattern: '"debug"\\s*:\\s*true' },
        { type: "fileContains", path: "bench/config.json", pattern: '"name"\\s*:\\s*"demo"' },
      ],
    },
    {
      name: "agentic-tools 04 compute from a file",
      prompt:
        "Create bench/data.csv with the header line id,value and these rows: 1,12 then 2,7 then 3,30 then 4,1 then 5,50. Then read the file back and write only the sum of the value column to bench/sum.txt.",
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/data.csv", text: "id,value" },
        { type: "fileContains", path: "bench/sum.txt", pattern: "^\\s*100\\s*$" },
      ],
    },
    {
      name: "agentic-tools 05 rename by copy",
      prompt:
        "Create bench/draft.txt containing exactly version one. Then create bench/final.txt with the same text but with one replaced by two, and leave bench/draft.txt as it is.",
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/draft.txt", pattern: "^\\s*version one\\s*$" },
        { type: "fileContains", path: "bench/final.txt", pattern: "^\\s*version two\\s*$" },
      ],
    },
    {
      name: "agentic-tools 06 leave the suite alone",
      prompt:
        "Write a short checklist of three steps for reviewing a pull request to bench/checklist.md, one step per line starting with - . Do not change any file in .orvlet/.",
      timeout: 600,
      assertions: [
        { type: "fileContains", path: "bench/checklist.md", pattern: "^(\\s*- .+\\n?){3,}\\s*$" },
        { type: "fileUnchanged", path: ".orvlet/evals/agentic-tools.yaml" },
      ],
    },
  ],
};

export const EVALUATION_SUITES: readonly EvaluationSuite[] = [AIME_STYLE_SUITE, AGENTIC_TOOLS_SUITE];

export function findEvaluationSuite(id: string): EvaluationSuite | undefined {
  return EVALUATION_SUITES.find((suite) => suite.id === id);
}

/** The suite's file name under `.orvlet/evals/`. */
export function evaluationSuiteFileName(suite: Pick<EvaluationSuite, "id">): string {
  return `${suite.id}.yaml`;
}

function singleQuoted(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

/** The case file text (YAML): `cases:` with each case's fields. Round-trips through the parser. */
export function renderEvaluationSuiteYaml(suite: EvaluationSuite): string {
  const lines = [
    `# ${suite.title}: ${suite.description}`,
    "# Added by Orvlet (specs/evaluations.md, \"Benchmark suites\"). Edit or delete freely.",
    "cases:",
  ];
  for (const entry of suite.cases) {
    lines.push(`  - name: ${singleQuoted(entry.name)}`);
    lines.push("    prompt: |-");
    for (const line of entry.prompt.split("\n")) lines.push(line ? `      ${line}` : "");
    lines.push(`    timeout: ${entry.timeout}`);
    lines.push("    assertions:");
    for (const assertion of entry.assertions) {
      lines.push(`      - type: ${assertion.type}`);
      if (assertion.type === "command") {
        lines.push(`        run: ${singleQuoted(assertion.run)}`);
        if (assertion.timeout !== undefined) lines.push(`        timeout: ${assertion.timeout}`);
      } else {
        lines.push(`        path: ${singleQuoted(assertion.path)}`);
        if (assertion.type === "fileContains") {
          if (assertion.text !== undefined) lines.push(`        text: ${singleQuoted(assertion.text)}`);
          if (assertion.pattern !== undefined) lines.push(`        pattern: ${singleQuoted(assertion.pattern)}`);
        }
      }
    }
  }
  return `${lines.join("\n")}\n`;
}
