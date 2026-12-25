// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cli-proof-rows-2474-2476.test.ts
// Built-CLI proofs (needs the bundle built) with a scripted model on 127.0.0.1 in an isolated home:
// row 2474 (approval control outsideWrites = block refuses writes outside the working folders in every
// mode and leaves the file uncreated) and row 2476 (subagents.effort pins the reasoning effort the
// subagent's model request carries). Set ORVLET_RECEIPT_ROOT to write cli-run.json under <root>/<row>/.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedHome, REPO_ROOT, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

const receiptRoot = process.env.ORVLET_RECEIPT_ROOT;
const record: Record<string, unknown> = {};
async function saveReceipt(row: number, data: unknown) {
  if (!receiptRoot) return;
  await mkdir(join(receiptRoot, String(row)), { recursive: true });
  await writeFile(join(receiptRoot, String(row), "cli-run.json"), `${JSON.stringify(data, null, 1)}\n`);
}

function toolMessages(body: Record<string, unknown>): string[] {
  return ((body.messages as Array<{ role: string; content?: unknown }>) ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));
}

async function setSandbox(home: string, outsideWrites: "ask" | "block") {
  await writeFile(
    join(home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: false, outsideWrites } }),
  );
}

test("row 2474: outsideWrites=block refuses Write/Edit outside the working folder in build, edit and yolo; inside writes work; the setting is the cause", { timeout: 300_000 }, async () => {
  // Not under the per-user temporary folder (which stays writable by design).
  await mkdir(join(REPO_ROOT, "scratch"), { recursive: true });
  const outsideDir = await mkdtemp(join(REPO_ROOT, "scratch", "outside-writes-n5-"));
  const runs: unknown[] = [];
  try {
    for (const mode of ["build", "edit", "yolo"] as const) {
      for (const setting of ["block", "ask"] as const) {
        const outsideFile = join(outsideDir, `${mode}-${setting}.txt`);
        const steps: ModelStep[] = [
          { toolCall: { name: "Write", arguments: { file_path: outsideFile, content: "outside write" } } },
          { toolCall: { name: "Write", arguments: { file_path: "inside.txt", content: "inside write" } } },
          { text: "Done." },
        ];
        const model = await startFakeModel(steps);
        const home = await createIsolatedHome(model.port);
        try {
          await setSandbox(home.home, setting);
          const result = await runCli(["exec", "--cwd", home.workspace, "--mode", mode, "write two files"], { env: home.env, cwd: home.workspace });
          const results = toolMessages(model.turnRequests.at(-1) ?? {});
          const outsideCreated = existsSync(outsideFile);
          const insideCreated = existsSync(join(home.workspace, "inside.txt"));
          runs.push({ mode, setting, exitCode: result.code, outsideCreated, insideCreated, toolResults: results });
          if (setting === "block") {
            assert.equal(outsideCreated, false, `${mode}: the outside file must not exist`);
            assert.match(results[0] ?? "", /blocked by the user's settings/u, `${mode}: ${results[0]}`);
          }
          if (setting === "ask" && mode === "yolo") assert.equal(outsideCreated, true, "control: without the setting Full access writes outside");
          // Inside writes: build asks (denied headless); edit and yolo allow.
          if (mode !== "build") assert.equal(insideCreated, true, `${mode}: inside write allowed`);
        } finally {
          await model.close();
          await home.cleanup();
        }
      }
    }
    // NotebookEdit and Edit targeting an outside file.
    // (NotebookEdit is not offered to the headless CLI's tool set, so Edit stands for the edit tools here.)
    for (const tool of ["Edit"] as const) {
      const outsideFile = join(outsideDir, "existing.txt");
      await writeFile(outsideFile, "alpha\n");
      const args = { file_path: outsideFile, old_string: "alpha", new_string: "beta" };
      const model = await startFakeModel([{ toolCall: { name: tool, arguments: args } }, { text: "Done." }]);
      const home = await createIsolatedHome(model.port);
      try {
        await setSandbox(home.home, "block");
        const before = readFileSync(outsideFile, "utf8");
        await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", `use ${tool}`], { env: home.env, cwd: home.workspace });
        const results = toolMessages(model.turnRequests.at(-1) ?? {});
        runs.push({ tool, mode: "yolo", setting: "block", unchanged: readFileSync(outsideFile, "utf8") === before, toolResults: results });
        assert.equal(readFileSync(outsideFile, "utf8"), before, `${tool}: outside file unchanged`);
        assert.match(results[0] ?? "", /blocked by the user's settings/u, `${tool}: ${results[0]}`);
      } finally {
        await model.close();
        await home.cleanup();
      }
    }
    record.row2474 = runs;
    await saveReceipt(2474, { row: 2474, bundle: "apps/orvlet-cli/packages/cli/dist/orvlet.cjs", runs });
  } finally {
    await rm(outsideDir, { recursive: true, force: true });
  }
});

const REASONING = { values: ["low", "medium", "high"], map: '{"reasoning_effort": reasoningLevel}' };

async function withReasoningHome(port: number, config: Record<string, unknown>) {
  const home = await createIsolatedHome(port, { contextWindow: 200_000, promptProfile: "full" });
  const file = join(home.home, ".orvlet", "v2", "provider_config.json");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const rule = parsed.config.modelConfigRules.providerModelRules[0];
  parsed.config.modelConfigRules.providerModelRules = [{ ...rule, config: { ...rule.config, optionSpecs: { reasoningLevel: REASONING } } }];
  await writeFile(file, JSON.stringify(parsed));
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify(config));
  return home;
}

const CHILD = "CHILD-EFFORT-TASK-4f2a";


test("row 2476: subagents.effort pins the reasoning effort the subagent's model request carries", { timeout: 300_000 }, async () => {
  const observed: Record<string, unknown> = {};
  for (const [label, config] of [["pinned-low", { subagents: { effort: "low" } }], ["unpinned", {}]] as const) {
    let parentCalls = 0;
    const model = await startFakeModel(async (body) => {
      if (toolMessages(body).length === 0 && parentCalls > 0) return { text: "Child done." };
      parentCalls += 1;
      if (parentCalls === 1) {
        return { toolCall: { name: "Agent", arguments: { description: "Helper", prompt: `${CHILD}: say hi.`, subagent_type: "general-purpose" } } };
      }
      return { text: "Parent done." };
    });
    const home = await withReasoningHome(model.port, config);
    try {
      const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", "Spawn a helper"], { env: { ...home.env, ORVLET_LOG_CONSOLE: "1" }, cwd: home.workspace, timeoutMs: 120_000 });
      const levels = model.turnRequests.map((body, index) => ({
        who: index === 0 ? "parent" : toolMessages(body).length === 0 ? "subagent" : "parent",
        reasoning_effort: body.reasoning_effort ?? null,
      }));
      observed[label] = { exitCode: result.code, levels };
      const parent = levels.find((level) => level.who === "parent");
      const child = levels.find((level) => level.who === "subagent");
      assert.ok(parent && child, `both requests seen: ${JSON.stringify(levels)} ${result.stderr.split("\n").filter((l) => /effort/iu.test(l)).join("|")} tools=${JSON.stringify(model.turnRequests.map(toolMessages))} all=${model.requests.length}`);
      assert.equal(parent.reasoning_effort, "high", "the parent runs at the model's default level");
      assert.equal(child.reasoning_effort, label === "pinned-low" ? "low" : "high", result.stderr.split("\n").filter((l) => /ffort/u.test(l)).slice(0, 12).join("\n"));
    } finally {
      await model.close();
      await home.cleanup();
    }
  }
  await saveReceipt(2476, { row: 2476, bundle: "apps/orvlet-cli/packages/cli/dist/orvlet.cjs", scope: "subagents.effort pin only; the keyword switch is a desktop composer setting with no CLI surface", observed });
});
