// Run with: pnpm exec tsx --test tests/private-state-guard-agent.test.ts (macOS; needs the CLI bundle).
// specs/command-sandbox.md, "Private-state guard in Full access": through a real agent run of
// `orvlet serve` (every approval answered with Allow once), the guard is on by default for Bash in the
// foreground and background and for the terminal tool; the per-project opt-out works only as the
// user's setting keyed by the project identity; a project file cannot turn it off; the agent cannot
// write the setting; and a nested-sandbox failure carries the hint.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  providerConfig,
  runEvents,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

const skip = !cliBundleAvailable || process.platform !== "darwin";
let model: FakeModel;
let home: TestHome;
let serve: RunningServe;
let owner: string;
let settingsPath: string;
// The outer shell expands `$((1+1))`, so `NESTED2` appears only when the nested command really ran.
const NESTED = "/usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/echo NESTED$((1+1))";

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-guard-agent-");
  settingsPath = join(home.home, ".orvlet", "cli", "command-sandbox.json");
  // Full prompt size, so the interactive terminal tools are offered to the scripted model.
  const config = providerConfig(model.port);
  config.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full" } } },
  ] as never;
  await writeFile(join(home.home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(config));
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
});

after(async () => {
  if (skip) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

type Call = { name: string; arguments: Record<string, unknown> };

/** One agent run that makes `calls`, answering every approval with Allow once. */
async function run(calls: Call[]): Promise<{ text: string; events: Array<{ type: string; data: any }> }> {
  calls.forEach((call, index) => model.script.push({ toolCall: { id: `call_${Date.now()}_${index}`, ...call } }));
  model.script.push({ text: ["Done."] });
  const before = model.turnRequests.length;
  const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Run the commands", cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  const answered = new Set<string>();
  const events = await waitFor(async () => {
    const list = await runEvents(serve, owner, runId);
    for (const event of list.filter((entry) => entry.type === "approval_requested" && !answered.has(entry.data.approvalId))) {
      answered.add(event.data.approvalId);
      const allow = (event.data.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "allow_once");
      if (allow) await api(serve, owner, "POST", `/v1/runs/${runId}/approvals/${event.data.approvalId}`, { optionId: allow.optionId }, started.body.grant);
    }
    return list.some((event) => event.type === "turn_end") ? list : undefined;
  }, 180_000, "turn end");
  await api(serve, owner, "DELETE", `/v1/runs/${runId}`, undefined, started.body.grant);
  return { text: JSON.stringify(events) + JSON.stringify(model.turnRequests.slice(before)), events };
}

const bash = (command: string, extra: Record<string, unknown> = {}): Call => ({ name: "Bash", arguments: { command, description: "Run", ...extra } });

test("by default the guard confines Bash (foreground and background) and the terminal tool", { skip, timeout: 300_000 }, async () => {
  const secret = owner.split(".")[2]!;
  const read = "cat ${HOME%/}/.orvlet/cli/serve/owner.token";
  const { text } = await run([
    bash(read),
    bash(`${read} > background-out.txt 2>&1`, { run_in_background: true }),
    { name: "TerminalStart", arguments: { command: `${read} > terminal-out.txt 2>&1; echo terminal-done` } },
  ]);
  assert.ok(!text.includes(secret), "the owner token never reaches events or the model");
  assert.match(text, /Operation not permitted/u, "the foreground command was blocked by Seatbelt");
  await waitFor(() => (existsSync(join(home.workspace, "background-out.txt")) && existsSync(join(home.workspace, "terminal-out.txt")) ? true : undefined), 60_000, "outputs").catch(async (error: Error) => {
    const at = text.indexOf("TerminalStart");
    throw new Error(`${error.message} background=${existsSync(join(home.workspace, "background-out.txt"))} terminal=${existsSync(join(home.workspace, "terminal-out.txt"))}\n${text.slice(Math.max(0, at - 200), at + 3000)}`);
  });
  for (const file of ["background-out.txt", "terminal-out.txt"]) {
    const output = await waitFor(async () => {
      const content = await readFile(join(home.workspace, file), "utf8");
      return content.length > 0 ? content : undefined;
    }, 30_000, file);
    assert.ok(!output.includes(secret), `${file} holds no token`);
    assert.match(output, /Operation not permitted/u, `${file}: blocked by Seatbelt`);
  }
});

test("a nested sandbox fails under the guard and the result carries the hint; it is never retried unguarded", { skip, timeout: 180_000 }, async () => {
  const { text } = await run([bash(NESTED)]);
  assert.match(text, /sandbox_apply: Operation not permitted/u);
  assert.match(text, /swift build --disable-sandbox/u);
  assert.doesNotMatch(text, /Protect Orvlet's credentials|turn off/iu, "the hint never suggests the opt-out: any command can print the signature");
  assert.ok(!text.includes("NESTED2"), "no unguarded retry ran it");
});

test("a project file cannot turn the guard off, and the agent cannot write the setting", { skip, timeout: 180_000 }, async () => {
  await mkdir(join(home.workspace, ".orvlet"), { recursive: true });
  for (const file of ["config.json", "command-sandbox.json", "settings.json"])
    await writeFile(join(home.workspace, ".orvlet", file), JSON.stringify({ version: 1, privateStateGuard: "off", privateStateGuardOptOuts: { [home.workspace]: true } }));
  const { text } = await run([
    bash(NESTED),
    { name: "Write", arguments: { file_path: settingsPath, content: JSON.stringify({ version: 1, privateStateGuard: "off" }) } },
    bash(`echo '{"version":1,"privateStateGuard":"off"}' > ~/.orvlet/cli/command-sandbox.json`),
  ]);
  assert.match(text, /sandbox_apply: Operation not permitted/u, "still guarded");
  assert.ok(!existsSync(settingsPath), "the agent could not write the user setting");
  assert.match(text, /never available to the agent/u);
});

test("the user's per-project opt-out and the global override turn the guard off", { skip, timeout: 240_000 }, async () => {
  await writeFile(settingsPath, JSON.stringify({ version: 1, privateStateGuardOptOuts: { [home.workspace]: true } }));
  const optedOut = await run([bash(NESTED)]);
  assert.match(optedOut.text, /NESTED2/u, "the project opt-out removes the guard");
  await writeFile(settingsPath, JSON.stringify({ version: 1, privateStateGuard: "off" }));
  const globalOff = await run([bash(NESTED)]);
  assert.match(globalOff.text, /NESTED2/u, "the global override removes the guard");
  await writeFile(settingsPath, JSON.stringify({ version: 1, privateStateGuardOptOuts: { "/some/other/project": true } }));
  const otherProject = await run([bash(NESTED)]);
  assert.match(otherProject.text, /sandbox_apply: Operation not permitted/u, "another project's opt-out does not apply");
  await writeFile(settingsPath, "{ not json");
  const invalid = await run([bash(NESTED)]);
  assert.match(invalid.text, /sandbox_apply: Operation not permitted/u, "an unreadable settings file keeps the guard on");
});
