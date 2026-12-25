// Benchmark suites (specs/evaluations.md, "Benchmark suites"): the bundled case files parse and
// validate, and their assertions pass for a correct result and fail for a wrong one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  AGENTIC_TOOLS_SUITE,
  AIME_STYLE_SUITE,
  EVALUATION_SUITES,
  renderEvaluationSuiteYaml,
} from "../packages/shared/src/evaluation-suites.ts";
import { parseEvaluationCaseFile } from "../apps/orvlet-cli/packages/bootstrap/src/evals/case-discovery.ts";
import { runAssertion } from "../apps/orvlet-cli/packages/bootstrap/src/evals/assertions.ts";

async function gitRepo(): Promise<{ root: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-suite-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
  await writeFile(join(root, ".orvlet", "evals", "agentic-tools.yaml"), renderEvaluationSuiteYaml(AGENTIC_TOOLS_SUITE));
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return { root, head: git("rev-parse", "HEAD") };
}

async function write(root: string, path: string, content: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

test("every suite renders to a case file that parses into its cases", () => {
  for (const suite of EVALUATION_SUITES) {
    const parsed = parseEvaluationCaseFile(renderEvaluationSuiteYaml(suite), `.orvlet/evals/${suite.id}.yaml`);
    assert.equal(parsed.problem, undefined, JSON.stringify(parsed.problem));
    assert.equal(parsed.cases.length, suite.cases.length);
    assert.deepEqual(
      parsed.cases.map((entry) => [entry.name, entry.prompt, entry.assertions]),
      suite.cases.map((entry) => [entry.name, entry.prompt, entry.assertions]),
    );
  }
  assert.equal(AIME_STYLE_SUITE.cases.length, 10);
  assert.equal(AGENTIC_TOOLS_SUITE.cases.length, 6);
});

test("AIME-style assertions accept the right answer (also zero-padded) and refuse others", async () => {
  const { root, head } = await gitRepo();
  try {
    for (const entry of AIME_STYLE_SUITE.cases) {
      const assertion = entry.assertions[0]!;
      const answer = Number(/0\*(\d+)/u.exec(assertion.type === "fileContains" ? (assertion.pattern ?? "") : "")![1]);
      const check = () => runAssertion({ assertion, worktree: root, projectRoot: root, fixtureCommit: head, env: process.env });
      await write(root, "answer.txt", `${answer}\n`);
      assert.equal((await check()).passed, true, entry.name);
      await write(root, "answer.txt", String(answer).padStart(3, "0"));
      assert.equal((await check()).passed, true, `${entry.name} padded`);
      await write(root, "answer.txt", `${answer + 1}`);
      assert.equal((await check()).passed, false, `${entry.name} wrong`);
      await write(root, "answer.txt", `The answer is ${answer}`);
      assert.equal((await check()).passed, false, `${entry.name} extra text`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agentic tool-use assertions pass for a complete result and fail for an incomplete one", async () => {
  const { root, head } = await gitRepo();
  const complete: Record<string, string> = {
    "bench/one.txt": "alpha\n",
    "bench/two.txt": "beta\n",
    "bench/three.txt": "gamma",
    "bench/notes/a.md": "red",
    "bench/notes/b.md": "green",
    "bench/notes/c.md": "the needle is here",
    "bench/notes/d.md": "blue",
    "bench/found.txt": "c.md\n",
    "bench/config.json": '{\n  "name": "demo",\n  "port": 9090,\n  "debug": true\n}\n',
    "bench/data.csv": "id,value\n1,12\n2,7\n3,30\n4,1\n5,50\n",
    "bench/sum.txt": "100",
    "bench/draft.txt": "version one\n",
    "bench/final.txt": "version two\n",
    "bench/checklist.md": "- Read the description\n- Run the tests\n- Review the diff\n",
  };
  try {
    for (const [path, content] of Object.entries(complete)) await write(root, path, content);
    const results = async () => {
      const outcomes: Array<[string, boolean]> = [];
      for (const entry of AGENTIC_TOOLS_SUITE.cases) {
        let passed = true;
        for (const assertion of entry.assertions) {
          passed &&= (await runAssertion({ assertion, worktree: root, projectRoot: root, fixtureCommit: head, env: process.env })).passed;
        }
        outcomes.push([entry.name, passed]);
      }
      return outcomes;
    };
    assert.ok((await results()).every(([, passed]) => passed), JSON.stringify(await results()));
    await write(root, "bench/config.json", '{"name": "demo", "port": 8080, "debug": true}');
    await write(root, "bench/sum.txt", "99");
    await write(root, ".orvlet/evals/agentic-tools.yaml", "cases: []\n");
    const failed = (await results()).filter(([, passed]) => !passed).map(([name]) => name);
    assert.deepEqual(failed, [
      "agentic-tools 03 edit in place",
      "agentic-tools 04 compute from a file",
      "agentic-tools 06 leave the suite alone",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orvlet eval --add-suite writes the suite once and --list-suites lists them", async () => {
  const { root } = await gitRepo();
  const cli = join(process.cwd(), "apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
  const home = await mkdtemp(join(tmpdir(), "orvlet-suite-home-"));
  const env = { ...process.env, HOME: home, ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet") };
  const run = (...args: string[]) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [cli, "eval", ...args], { cwd: root, env, encoding: "utf8" }) };
    } catch (error) {
      const failure = error as { status: number; stdout: string; stderr: string };
      return { code: failure.status, stdout: failure.stdout + failure.stderr };
    }
  };
  try {
    const listed = run("--list-suites");
    assert.equal(listed.code, 0);
    assert.match(listed.stdout, /^aime-style\tAIME-style math/mu);
    assert.match(listed.stdout, /^agentic-tools\t/mu);
    const added = run("--add-suite", "aime-style");
    assert.equal(added.code, 0, added.stdout);
    const file = join(root, ".orvlet", "evals", "aime-style.yaml");
    assert.equal(added.stdout.trim().endsWith("aime-style.yaml"), true);
    assert.equal(await readFile(file, "utf8"), renderEvaluationSuiteYaml(AIME_STYLE_SUITE));
    await writeFile(file, "# my edits\n");
    const again = run("--add-suite", "aime-style");
    assert.equal(again.code, 2);
    assert.match(again.stdout, /already exists/);
    assert.equal(await readFile(file, "utf8"), "# my edits\n", "an existing file is never replaced");
    assert.equal(run("--add-suite", "nope").code, 2);
    // The existing runner discovers the added cases.
    await rm(file);
    run("--add-suite", "aime-style");
    const cases = run("--list", "--json");
    assert.equal(cases.code, 0, cases.stdout);
    const line = JSON.parse(cases.stdout.trim().split("\n").at(-1)!) as { cases: Array<{ name: string }> };
    assert.equal(line.cases.filter((entry) => entry.name.startsWith("aime-style ")).length, 10);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("orvlet eval --add-suite refuses a .orvlet symlink that points outside the project", async () => {
  const { root } = await gitRepo();
  const outside = await mkdtemp(join(tmpdir(), "orvlet-suite-outside-"));
  const cli = join(process.cwd(), "apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
  const home = await mkdtemp(join(tmpdir(), "orvlet-suite-home-"));
  const env = { ...process.env, HOME: home, ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet") };
  const run = (...args: string[]) => {
    try {
      return { code: 0, stdout: execFileSync(process.execPath, [cli, "eval", ...args], { cwd: root, env, encoding: "utf8" }) };
    } catch (error) {
      const failure = error as { status: number; stdout: string; stderr: string };
      return { code: failure.status, stdout: failure.stdout + failure.stderr };
    }
  };
  try {
    await rm(join(root, ".orvlet"), { recursive: true, force: true });
    await symlink(outside, join(root, ".orvlet"));
    const refused = run("--add-suite", "aime-style");
    assert.equal(refused.code, 2, refused.stdout);
    assert.match(refused.stdout, /symbolic link that points outside the project/);
    assert.deepEqual(await readdir(outside), [], "nothing was created outside the project");
    // A link that stays inside the project is followed.
    await rm(join(root, ".orvlet"));
    await mkdir(join(root, "config", "orvlet"), { recursive: true });
    await symlink(join(root, "config", "orvlet"), join(root, ".orvlet"));
    const added = run("--add-suite", "aime-style");
    assert.equal(added.code, 0, added.stdout);
    assert.ok((await readFile(join(root, "config", "orvlet", "evals", "aime-style.yaml"), "utf8")).length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
