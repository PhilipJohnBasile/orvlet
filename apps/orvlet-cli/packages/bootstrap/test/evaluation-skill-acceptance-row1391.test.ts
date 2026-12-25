// Production source CLI, headless agent, Skill/Write tools and ordinary graders. The local
// scripted provider proves integration and cost accounting, not model quality.
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "./acp-harness.ts";

const ROOT = resolve(import.meta.dirname, "../../../../..");
const NAME = "row1391-paired-review";
const MARKER = "ROW1391_SELECTED_SKILL_CONTENT";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

test("two ordinary CLI cases load only the treatment skill and report actual priced grader deltas", { timeout: 180_000 }, async (t) => {
  const observations: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!request.url?.includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }
      const serialized = JSON.stringify(body.messages ?? []);
      const toolNames = (body.tools ?? []).map((tool: { function?: { name?: string } }) => tool.function?.name);
      const agent = toolNames.length > 0;
      const treatment = serialized.includes(NAME);
      const caseName = serialized.includes("ROW1391_CASE_TWO") ? "case-two" : "case-one";
      const loaded = serialized.includes(MARKER);
      const wrote = (body.messages ?? []).some((message: { tool_calls?: Array<{ function?: { name?: string } }> }) =>
        message.tool_calls?.some((call) => call.function?.name === "Write"));
      const worktree = /([^\s"\\]+\/eval-worktrees\/row1391paired_(?:with_skill|baseline)\/\d+)/u.exec(serialized)?.[1];
      let message: Record<string, unknown> = { role: "assistant", content: "Completed fixture." };
      if (agent) {
        observations.push({ caseName, treatment, loaded, wrote, worktree, tools: toolNames });
        if (treatment && !loaded) {
          assert.ok(toolNames.includes("Skill"));
          message = { role: "assistant", content: "", tool_calls: [{ id: `${caseName}-skill`, type: "function", function: { name: "Skill", arguments: JSON.stringify({ skill: NAME, args: "" }) } }] };
        } else if (treatment && !wrote) {
          assert.ok(worktree, "the ordinary request carries its private worktree");
          message = { role: "assistant", content: "", tool_calls: [{ id: `${caseName}-write`, type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: join(worktree!, "result.txt"), content: `applied ${caseName}` }) } }] };
        }
      }
      const base = { id: "row1391-paired", created: 1, model: "fixture-model" };
      const finish = message.tool_calls ? "tool_calls" : "stop";
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }));
      } else {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const delta = message.tool_calls ? { role: "assistant", tool_calls: (message.tool_calls as Record<string, unknown>[]).map((call, index) => ({ index, ...call })) } : message;
        const send = (value: unknown) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...value as object })}\n\n`);
        send({ choices: [{ index: 0, delta, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } });
        response.end("data: [DONE]\n\n");
      }
    })().catch((error) => { if (!response.headersSent) response.writeHead(500); response.end(String(error)); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const home = await createAcpHome(address.port, undefined, { modelProperties: {
    contextWindow: 131_072, promptProfile: "full", price: { inputPerMillion: 1_000, outputPerMillion: 1_000 },
  } });
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); await home.cleanup(); });
  const selectedSkill = join(home.home, "selected-skill");
  await mkdir(selectedSkill);
  const skillFile = join(selectedSkill, "SKILL.md");
  await writeFile(skillFile, `---\nname: ${NAME}\ndescription: Review the evaluation case and create its result file.\n---\n${MARKER}\nWrite result.txt containing the requested case's answer.\n`);
  const originalSkill = hash(await readFile(skillFile));
  await mkdir(join(home.workspace, "evals"));
  await writeFile(join(home.workspace, "README.md"), "The fixture must remain unchanged.\n");
  const cases = ["one", "two"].map((suffix) => ({
    name: `case-${suffix}`, prompt: `ROW1391_CASE_${suffix.toUpperCase()} Use the review skill to write result.txt.`, timeout: 100,
    assertions: [
      { type: "fileContains", path: "result.txt", text: `applied case-${suffix}` },
      { type: "fileUnchanged", path: "README.md" },
      { type: "command", run: "node -e \"process.exit(require('fs').existsSync('result.txt') ? 0 : 1)\"" },
    ],
  }));
  const casesFile = join(home.workspace, "evals", "paired.yaml");
  await writeFile(casesFile, JSON.stringify({ cases }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home.workspace, encoding: "utf8", env: { ...home.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).trim();
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "Paired cases");
  const fixture = git("rev-parse", "HEAD");
  const tsconfig = process.env.TSX_TSCONFIG_PATH;
  const child = spawn(process.execPath, ["--import", join(ROOT, "node_modules/tsx/dist/loader.mjs"), join(ROOT, "apps/orvlet-cli/packages/cli/src/main.ts"), "eval", "--cwd", home.workspace, "--model", "fixture/fixture-model", "--compare-skill", selectedSkill, "--run-id", "row1391paired"], { cwd: ROOT, env: { ...home.env, TSX_TSCONFIG_PATH: tsconfig ? resolve(tsconfig) : tsconfig }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); }); child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  const [exitCode] = await once(child, "close");
  const output = process.env.ORVLET_ROW1391_EVIDENCE;
  if (output) { await mkdir(output, { recursive: true }); await writeFile(join(output, "report.txt"), stdout); await writeFile(join(output, "stderr.txt"), stderr); }
  assert.equal(exitCode, 1, `${stderr}\n${stdout}`);
  for (const suffix of ["one", "two"]) {
    assert.match(stdout, new RegExp(`case-${suffix} / fixture/fixture-model: failed → passed`, "u"));
    assert.ok(observations.some((item) => item.caseName === `case-${suffix}` && item.treatment === true && item.loaded === true));
    assert.ok(observations.some((item) => item.caseName === `case-${suffix}` && item.treatment === false && item.loaded === false));
  }
  assert.match(stdout, /2\/2 priced pairs/u);
  assert.match(stdout, /\$0\.0170 → \$0\.0510 \(Δ \+\$0\.0340\)/u);
  assert.match(stdout, /command exits 0:.*fail → pass/u);
  assert.equal(hash(await readFile(skillFile)), originalSkill);
  assert.equal(git("rev-parse", "HEAD"), fixture);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  const transcripts: Record<string, string> = {};
  const transcriptRoot = join(home.home, ".orvlet", "cli", "evals", "transcripts");
  for (const condition of ["row1391paired_with_skill", "row1391paired_baseline"]) {
    for (const filename of await readdir(join(transcriptRoot, condition))) {
      const text = await readFile(join(transcriptRoot, condition, filename), "utf8");
      transcripts[`${condition}/${filename}`] = text;
      assert.match(text, /"type":"result"/u);
      if (condition.endsWith("with_skill")) assert.match(text, new RegExp(MARKER, "u"));
      else assert.ok(!text.includes(MARKER));
    }
  }
  assert.equal(Object.keys(transcripts).length, 4);
  if (output) await writeFile(join(output, "actual-evidence.json"), JSON.stringify({ row: 1391, scope: "standalone local skill", fixture, originalSkill, cases, observations, transcripts, exitCode, childClosed: true, sourceCLI: join(ROOT, "apps/orvlet-cli/packages/cli/src/main.ts"), limitations: ["Scripted local provider; no model quality claim.", "No whole-plugin manifest comparison or native UI acceptance."] }, null, 2));
});
