// Built CLI with a disposable local skill and a scripted loopback provider; no external model.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createIsolatedHome,
  runCli,
  startFakeModel,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const model = await startFakeModel([]);
const fixture = await createIsolatedHome(model.port);
const configPath = join(fixture.home, ".orvlet", "cli", "config.json");
const skillPath = join(fixture.workspace, ".orvlet", "skills", "fixture-skill", "SKILL.md");
const catalogMarker = "AUTOMATIC_CATALOG_SENTINEL";
const contentMarker = "EXPLICIT_SKILL_CONTENT_SENTINEL";
const catalogHeader = "The following skills are available for use with the Skill tool:";
const guidance = "When the user types `/<skill-name>`";
const receipt = {
  directory: fixture.home,
  scope:
    "Built source CLI and actual provider payloads using a scripted loopback provider and real on-disk skill. No production-model skill selection, desktop, or packaged-release claim.",
  checks: [],
};
const saved = {
  plugins: { enabled: false },
  features: { mcp: false, memory: false },
  skills: { includeInstructions: false },
};
const persist = async () => {
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
  await writeFile(
    join(fixture.home, "provider-requests.json"),
    JSON.stringify(model.turnRequests, null, 2),
  );
};
const messages = (request) => JSON.stringify(request.messages);
const hasSkill = (request) => request.tools.some((tool) => tool.function?.name === "Skill");
async function run(prompt, steps, extra = []) {
  assert.equal(model.script.length, 0, "prior provider script must be consumed");
  model.script.push(...steps);
  const start = model.turnRequests.length;
  const result = await runCli(
    [
      "exec",
      prompt,
      "--output-format",
      "json",
      ...(extra.includes("--resume") ? [] : ["--agent-profile", "custom:fixture-full"]),
      ...extra,
    ],
    { env: fixture.env, cwd: fixture.workspace, timeoutMs: 45_000 },
  );
  await persist();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(model.script.length, 0, "actual provider requests must consume each expected step");
  return { output: JSON.parse(result.stdout), requests: model.turnRequests.slice(start) };
}
const callSkill = { toolCall: { name: "Skill", arguments: { skill: "fixture-skill" } } };
const callChild = {
  toolCall: {
    name: "Agent",
    arguments: {
      description: "Inspect catalog fixture",
      prompt: "CHILD_REQUEST_SENTINEL: respond without tools.",
      subagent_type: "general-purpose",
    },
  },
};
try {
  await mkdir(join(fixture.workspace, ".orvlet", "agents"), { recursive: true });
  await writeFile(
    join(fixture.workspace, ".orvlet", "agents", "fixture-full.md"),
    "---\nname: fixture-full\ndescription: Local qualification profile\npromptProfile: full\n---\nUse the explicit qualification prompt.\n",
  );
  await mkdir(join(skillPath, ".."), { recursive: true });
  await writeFile(
    skillPath,
    `---\nname: fixture-skill\ndescription: ${catalogMarker}\n---\n${contentMarker}\n`,
  );
  await writeFile(configPath, JSON.stringify(saved));
  const originalConfig = await readFile(configPath);
  const originalSkill = await readFile(skillPath);
  const off = await run("Inspect automatic context only.", [{ text: "off" }]);
  assert.equal(off.requests.length, 1);
  assert.ok(hasSkill(off.requests[0]));
  assert.ok(!messages(off.requests[0]).includes(catalogMarker));
  assert.ok(!messages(off.requests[0]).includes(catalogHeader));
  assert.ok(!messages(off.requests[0]).includes(guidance));
  receipt.checks.push(
    "Saved false omits automatic catalog and guidance from actual provider payload while Skill remains offered",
  );
  await persist();

  const on = await run(
    "Inspect automatic context only.",
    [{ text: "on" }],
    ["--config", "skills.includeInstructions=true"],
  );
  assert.ok(messages(on.requests[0]).includes(catalogMarker));
  assert.ok(messages(on.requests[0]).includes(catalogHeader));
  assert.ok(messages(on.requests[0]).includes(guidance));
  const restored = await run("Fresh invocation.", [{ text: "restored" }]);
  assert.ok(!messages(restored.requests[0]).includes(catalogMarker));
  assert.deepEqual(await readFile(configPath), originalConfig);
  receipt.checks.push(
    "Per-run true restores actual catalog/guidance; fresh process restores saved false with unchanged config bytes",
  );
  await persist();

  const listed = await runCli(["skills", "list", "--json"], {
    env: fixture.env,
    cwd: fixture.workspace,
  });
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /fixture-skill/);
  const inspected = await runCli(["skills", "inspect", "fixture-skill", "--json"], {
    env: fixture.env,
    cwd: fixture.workspace,
  });
  assert.equal(inspected.code, 0, inspected.stderr);
  assert.ok(inspected.stdout.includes(contentMarker));
  const explicit = await run("Please use /fixture-skill explicitly.", [
    callSkill,
    { text: "skill loaded" },
  ]);
  assert.equal(explicit.requests.length, 2);
  assert.ok(!messages(explicit.requests[0]).includes(contentMarker));
  assert.ok(messages(explicit.requests[1]).includes(contentMarker));
  assert.ok(!messages(explicit.requests[1]).includes(catalogHeader));
  receipt.checks.push(
    "Saved false preserves real CLI discovery/inspection and explicit Skill tool loading from disk",
  );
  await persist();

  const historical = await run(
    "Please use /fixture-skill for history.",
    [callSkill, { text: "HISTORICAL_REPLY_SENTINEL" }],
    ["--config", "skills.includeInstructions=true"],
  );
  assert.ok(historical.output.sessionId);
  const resumed = await run(
    "Continue the saved task.",
    [{ text: "resumed" }],
    ["--resume", historical.output.sessionId],
  );
  assert.ok(messages(resumed.requests[0]).includes(contentMarker));
  assert.ok(messages(resumed.requests[0]).includes("HISTORICAL_REPLY_SENTINEL"));
  // Past automatic attachments are reprojected by the existing resume owner; explicit history is retained.
  assert.ok(!messages(resumed.requests[0]).includes(catalogHeader));
  receipt.checks.push({
    check:
      "Cold resume with saved false retains previously accepted explicit Skill result and assistant history; no new automatic catalog",
    sessionId: historical.output.sessionId,
  });
  await persist();

  const denied = await run(
    "Please use /fixture-skill explicitly.",
    [callSkill, { text: "denied" }],
    ["--config", 'permission.disallowedTools=["Skill"]'],
  );
  assert.equal(denied.requests.length, 2);
  assert.ok(hasSkill(denied.requests[0]), "permission denial is distinct from provider visibility");
  assert.ok(!messages(denied.requests[1]).includes(contentMarker));
  assert.match(messages(denied.requests[1]), /denied|not allowed|permission/i);
  receipt.checks.push(
    "Explicit permission denial still rejects Skill and never sends skill content to the provider",
  );
  await persist();

  const childOff = await run("Delegate to one subagent.", [
    callChild,
    { text: "child done" },
    { text: "parent done" },
  ]);
  assert.equal(childOff.requests.length, 3);
  const childRequestOff = childOff.requests.find((request) =>
    messages(request).includes("Agent threads always have their cwd reset"),
  );
  assert.ok(childRequestOff, "real child context must be observed");
  assert.ok(!messages(childRequestOff).includes(catalogHeader));
  assert.ok(hasSkill(childRequestOff));
  assert.deepEqual(await readFile(configPath), originalConfig);
  await writeFile(configPath, JSON.stringify({ plugins: saved.plugins, features: saved.features }));
  const defaultConfig = await readFile(configPath);
  const childDefault = await run("Delegate to one subagent.", [
    callChild,
    { text: "child default done" },
    { text: "parent default done" },
  ]);
  assert.equal(childDefault.requests.length, 3);
  const childRequestDefault = childDefault.requests.find((request) =>
    messages(request).includes("Agent threads always have their cwd reset"),
  );
  assert.ok(childRequestDefault);
  assert.ok(messages(childDefault.requests[0]).includes(catalogHeader));
  assert.ok(messages(childRequestDefault).includes(catalogMarker));
  assert.ok(messages(childRequestDefault).includes(catalogHeader));
  const defaultDisabled = await run(
    "Disable automatic context for this invocation.",
    [{ text: "default disabled" }],
    ["--config", "skills.includeInstructions=false"],
  );
  assert.ok(hasSkill(defaultDisabled.requests[0]));
  assert.ok(!messages(defaultDisabled.requests[0]).includes(catalogHeader));
  assert.ok(!messages(defaultDisabled.requests[0]).includes(guidance));
  assert.deepEqual(await readFile(configPath), defaultConfig);
  assert.deepEqual(await readFile(skillPath), originalSkill);
  receipt.checks.push(
    "New actual Agent child requests inherit saved false and default true; default main catalog restored and explicit false suppresses it; files unchanged by CLI",
  );
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await model.close();
  await persist();
  console.log(JSON.stringify(receipt, null, 2));
}
