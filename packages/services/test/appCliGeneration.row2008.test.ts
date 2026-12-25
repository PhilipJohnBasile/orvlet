// Run with: pnpm exec tsx --test packages/services/test/appCliGeneration.row2008.test.ts
// specs/app-cli-generation.md: the service plans a CLI wrapper plus a skill for a local app, shows
// exactly what will be written, and writes both files through the port it is given — the guarded
// write path in a Host, a scripted fake here. No real app is needed for this proof: generation is
// deterministic text; driving a real app with the wrapper is the missing real-app run.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_CLI_LIMITS,
  generateAppCli,
  validateAppCliPlan,
  type AppCliPlan,
} from "@orvlet/shared/app-cli-generation";
import { createAppCliGeneratorService, createFileAppCliWritePort } from "../src/app-cli/appCliGeneratorService.js";

const PLAN: AppCliPlan = {
  appName: "Reports",
  bundleId: "com.example.Reports",
  actions: [
    { name: "export-doc", description: "Export the open document", command: 'open -a Reports --args --export "$1"' },
    { name: "new-report", description: "Start a new report", command: "open -a Reports --args --new", needsApproval: true },
  ],
};

test("the preview shows exactly the files that will be written, before anything is written", async () => {
  const service = createAppCliGeneratorService();
  const preview = await service.preview(PLAN);
  assert.ok("files" in preview, JSON.stringify(preview));
  if (!("files" in preview)) return;
  assert.deepEqual(preview.files.map((file) => file.path), [".orvlet/app-cli/reports-cli", ".orvlet/skills/reports-cli/SKILL.md"]);
  const wrapper = preview.files[0]!.content;
  assert.match(wrapper, /^#!/u);
  assert.match(wrapper, /set -eu/u, "the wrapper stops at the first error");
  assert.match(wrapper, /if \[ "\$action" = 'export-doc' \]; then/u);
  assert.match(wrapper, /exec open -a Reports --args --export "\$1" "\$@"/u, "the action runs with the caller's arguments");
  assert.match(wrapper, /usage\(\)/u);
  const skill = preview.files[1]!.content;
  assert.match(skill, /^---\nname: reports-cli\n/u);
  assert.match(skill, /`reports-cli export-doc \[arguments…\]`/u);
  assert.match(skill, /ask the user before running this one/u, "an action marked needsApproval says so");
  assert.match(skill, /Do not fall back to clicking or typing/u, "the skill forbids GUI automation");
});

test("generation writes both files through the port, and the plan's paths match the preview", async () => {
  const service = createAppCliGeneratorService();
  const written = new Map<string, string>();
  const result = await service.generate(PLAN, {
    async write(path, content) {
      written.set(path, content);
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual([...written.keys()].sort(), [".orvlet/app-cli/reports-cli", ".orvlet/skills/reports-cli/SKILL.md"]);
  assert.deepEqual(result.written.sort(), [".orvlet/app-cli/reports-cli", ".orvlet/skills/reports-cli/SKILL.md"]);
  const preview = await service.preview(PLAN);
  assert.ok("files" in preview);
  if (!("files" in preview)) return;
  for (const file of preview.files) assert.equal(written.get(file.path), file.content, `bytes differ for ${file.path}`);
});

test("validation refuses unsafe and malformed plans with a reason, and writes nothing", async () => {
  assert.deepEqual(validateAppCliPlan(PLAN), []);
  const problems = validateAppCliPlan({
    appName: "",
    actions: [
      { name: "Bad Name", description: "", command: "" },
      { name: "ok", description: "", command: "true" },
      { name: "ok", description: "", command: "true" },
      { name: "multi", description: "", command: "true\nrm -rf /" },
    ],
  });
  assert.equal(problems.length, 5, problems.join("\n"));
  assert.match(problems[0]!, /Name the app/u);
  assert.match(problems[1]!, /lowercase letters, digits and dashes/u);
  assert.match(problems[2]!, /command line/u, "the same action also has no command");
  assert.match(problems.join("\n"), /used twice/u);
  assert.match(problems[4]!, /one short line/u, "a newline in a command is refused");
  const tooMany = validateAppCliPlan({
    appName: "Big",
    actions: Array.from({ length: APP_CLI_LIMITS.actions + 1 }, (_, index) => ({
      name: `act-${index}`,
      description: "",
      command: "true",
    })),
  });
  assert.match(tooMany.join("\n"), /at most 40 actions/u);

  const service = createAppCliGeneratorService();
  const writes: string[] = [];
  const failed = await service.generate({ appName: "", actions: [] }, {
    async write(path) {
      writes.push(path);
    },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(writes, [], "nothing is written for a refused plan");
});

test("names are derived from the app name; the same plan always generates the same bytes", () => {
  const first = generateAppCli(PLAN);
  const second = generateAppCli(PLAN);
  assert.ok(first.ok && second.ok);
  if (!first.ok || !second.ok) return;
  assert.equal(first.wrapperName, "reports-cli");
  assert.equal(first.wrapper, second.wrapper, "generation is deterministic");
  assert.equal(first.skill, second.skill);
  const odd = generateAppCli({ appName: "  Ünïcode App!!  ", actions: [{ name: "run", description: "", command: "true" }] });
  assert.ok(odd.ok);
  if (!odd.ok) return;
  assert.match(odd.wrapperName, /^[a-z0-9-]+$/u, "the file name is always safe");
});

test("the file port writes the wrapper executable and the skill readable, under .orvlet/", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-app-cli-"));
  try {
    const service = createAppCliGeneratorService();
    const result = await service.generate(PLAN, createFileAppCliWritePort(root));
    assert.equal(result.ok, true);
    const wrapperPath = join(root, ".orvlet", "app-cli", "reports-cli");
    const skillPath = join(root, ".orvlet", "skills", "reports-cli", "SKILL.md");
    assert.match(await readFile(wrapperPath, "utf8"), /^#!/u);
    assert.match(await readFile(skillPath, "utf8"), /^---/u);
    assert.equal((await stat(wrapperPath)).mode & 0o111, 0o111, "the wrapper is executable");
    assert.equal((await stat(skillPath)).mode & 0o111, 0, "the skill is not executable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
