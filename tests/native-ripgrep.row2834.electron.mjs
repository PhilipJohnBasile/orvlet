// Row 2834 (specs/in-process-search.md "Native ripgrep"): the built app's Grep tool runs the bundled native `rg`.
// A scripted model calls Grep (three shapes, twice each) over a generated 20,000-file tree. Phase A: default launch (the Host names its
// bundled rg in ORVLET_RG_BINARY). Phase B: launched with ORVLET_NATIVE_RIPGREP=off (WASM ripgrep). The poller records every `rg`
// process whose ancestor is the app; phase A must show some, phase B none; results must be equal across phases.
// Run: lane.sh app <who> -- node --import tsx tests/native-ripgrep.row2834.electron.mjs  (receipt: ORVLET_TEST_OUT_DIR/app-run.json)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || "/tmp/orvlet-row2834";
await mkdir(output, { recursive: true });
const report = { row: 2834, startedAt: new Date().toISOString(), checks: [], errors: [], phases: {} };
const FILES = 20_000;

let handler = async () => ({ text: "Fixture title" });
const model = await startScriptedModel((text, body, offersTools) => handler(text, body, offersTools));

async function buildTree(root) {
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "kappa"];
  let matching = 0;
  for (let d = 0; d < 200; d += 1) {
    const dir = join(root, "tree", `d${String(d).padStart(3, "0")}`);
    await mkdir(dir, { recursive: true });
    const writes = [];
    for (let f = 0; f < FILES / 200; f += 1) {
      const n = d * (FILES / 200) + f;
      const lines = [];
      for (let l = 0; l < 20; l += 1) lines.push(`export const ${words[(n + l) % 8]}_${n}_${l} = ${n * l}; // ${words[(n * 3 + l) % 8]} helper`);
      if (n % 97 === 0) { lines.splice(7, 0, `const marker = "needle_row2834_${n}";`); matching += 1; }
      writes.push(writeFile(join(dir, `file${f}.${f % 2 ? "ts" : "js"}`), `${lines.join("\n")}\n`));
    }
    await Promise.all(writes);
  }
  return matching;
}

const CALLS = (tree) => [
  { label: "files_with_matches literal", arguments: { pattern: "needle_row2834_", path: tree, output_mode: "files_with_matches", head_limit: 1000 } },
  { label: "content regex + glob", arguments: { pattern: "needle_row2834_\\d+", path: tree, glob: "*.ts", output_mode: "content", head_limit: 1000 } },
  { label: "count", arguments: { pattern: "needle_row2834_", path: tree, output_mode: "count", head_limit: 1000 } },
  { label: "files_with_matches common word", arguments: { pattern: "epsilon_1\\d{3}_3", path: tree, output_mode: "files_with_matches", head_limit: 1000 } },
];

async function psTable() {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 64 << 20 }).catch(() => ({ stdout: "" }));
  return stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], command: m[3] }));
}
const treeOf = (rows, rootPid) => {
  const set = new Set([rootPid]);
  for (let grew = true; grew;) { grew = false; for (const r of rows) if (!set.has(r.pid) && set.has(r.ppid)) { set.add(r.pid); grew = true; } }
  return set;
};

async function phase(name, fixture, extraEnv, tree) {
  const calls = CALLS(tree);
  const ROUNDS = 2;
  const sent = [];
  const answers = [];
  handler = async (text, body, offersTools) => {
    if (!offersTools) return { text: "Grep search" };
    const names = (body.tools ?? []).map((tool) => tool.function?.name);
    report.toolsOffered ??= names;
    const results = (body.messages ?? []).filter((m) => m.role === "tool");
    if (names.includes("Agent")) {
      // The parent: start the Grep subagent once, then finish.
      if (results.length === 0) return { toolCall: { id: "agent-1", name: "Agent", arguments: { subagent_type: "grepper", description: "Grep the tree", prompt: "Run the Grep searches I scripted." } } };
      return { text: "Grep searches done." };
    }
    report.childToolsOffered ??= names;
    while (answers.length < results.length) answers.push({ at: Date.now(), text: typeof results[answers.length].content === "string" ? results[answers.length].content : JSON.stringify(results[answers.length].content) });
    const index = sent.length;
    if (names.includes("Grep") && index < calls.length * ROUNDS) {
      sent.push(Date.now());
      const call = calls[index % calls.length];
      return { toolCall: { id: `grep-${index + 1}`, name: "Grep", arguments: call.arguments } };
    }
    return { text: "Subagent finished." };
  };
  const out = { name, calls: [], rgSightings: [], envCarriers: [] };
  let desktop;
  let polling = true;
  let poller;
  try {
    desktop = await launchDesktop({ modelPort: model.port, name: `row2834-${name}`, reuseFixture: fixture, watchdogMs: 700_000, launchTimeoutMs: 120_000, extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ...extraEnv } });
    const rootPid = desktop.app.process().pid;
    const seen = new Map();
    poller = (async () => {
      while (polling) {
        const rows = await psTable();
        const inTree = treeOf(rows, rootPid);
        for (const r of rows) {
          if (inTree.has(r.pid) && !seen.has(r.pid) && /(^|\/)rg\s/u.test(r.command)) seen.set(r.pid, { pid: r.pid, ppid: r.ppid, command: r.command.slice(0, 200).replace(process.cwd(), "<worktree>"), seenAt: Date.now() });
        }
      }
    })();
    const { page } = desktop;
    const input = page.getByTestId("v4-composer-input");
    await input.click();
    await input.fill("Search the generated tree with Grep several ways.");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-timeline").getByText("Grep searches done.").first().waitFor({ timeout: 600_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
    polling = false; await poller;
    out.rgSightings = [...seen.values()];
    const rows = await psTable();
    const inTree = treeOf(rows, rootPid);
    for (const r of rows.filter((x) => inTree.has(x.pid))) {
      const env = await run("ps", ["-ww", "-E", "-p", String(r.pid), "-o", "command="], { maxBuffer: 16 << 20 }).then((v) => v.stdout, () => "");
      out.envNames ??= [];
      out.envNames.push({ pid: r.pid, command: r.command.slice(0, 90).replace(process.cwd(), "<worktree>"), orvletVars: [...new Set(env.match(/\bORVLET_[A-Z0-9_]+(?==)/gu) ?? [])].sort() });
      const match = /ORVLET_RG_BINARY=(\S+)/u.exec(env);
      if (match) out.envCarriers.push({ pid: r.pid, command: r.command.slice(0, 80), value: match[1].replace(process.cwd(), "<worktree>") });
    }
    out.calls = sent.map((at, i) => ({
      label: calls[i % calls.length].label,
      round: Math.floor(i / calls.length),
      ms: answers[i] ? answers[i].at - at : null,
      text: answers[i]?.text ?? "",
    }));
    assert.deepEqual(desktop.pageErrors, []);
  } catch (error) {
    polling = false;
    out.failure = { requests: model.requests.map((r) => ({ offersTools: r.offersTools, text: r.text.slice(-300) })).slice(-4), body: await desktop?.page.locator("body").innerText().then((t) => t.slice(0, 1500)).catch(() => ""), sent: sent.length, answers: answers.length };
    await desktop?.page.screenshot({ path: join(output, `failure-${name}.png`) }).catch(() => {});
    report.phaseFailure = out;
    throw error;
  } finally {
    polling = false;
    if (desktop) await desktop.close();
  }
  return out;
}

try {
  const fixture = await createAcpHome(model.port);
  // The Full prompt profile offers Grep (local endpoints default to the Compact profile, which leaves it out).
  const providerPath = fixture.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE;
  const provider = JSON.parse(await readFile(providerPath, "utf8"));
  provider.config.modelConfigRules.providerModelRules.push({ providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full" } } });
  await writeFile(providerPath, JSON.stringify(provider));
  // With Bash available an agent is offered shell find/grep instead of Grep (specs/in-process-search.md). A user subagent without Bash
  // is offered Grep, so the scripted parent starts that subagent and the subagent runs the Grep calls.
  await mkdir(join(fixture.home, ".orvlet/agents"), { recursive: true });
  await writeFile(join(fixture.home, ".orvlet/agents/grepper.md"), "---\nname: grepper\ndescription: Searches file contents with the Grep tool and reports what it found.\ntools: Grep, Read\npromptProfile: full\n---\nSearch with the Grep tool exactly as asked, then reply done.\n");
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, computerUseEnabled: false,
      browserUseChromeEnabled: false, voiceInputEnabled: false, voiceWakeWordEnabled: false, companionPetEnabled: false,
      orvletEngineKeepRunning: false,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  const matching = await buildTree(fixture.workspace);
  const tree = join(fixture.workspace, "tree");
  report.tree = { files: FILES, filesWithNeedle: matching, path: "<workspace>/tree" };

  report.phases.native = await phase("native", fixture, {}, tree);
  report.phases.wasm = await phase("wasm", fixture, { ORVLET_NATIVE_RIPGREP: "off" }, tree);
  const native = report.phases.native;
  const wasm = report.phases.wasm;
  report.sampleResults = native.calls.slice(0, 4).map((c) => ({ label: c.label, ms: c.ms, head: c.text.slice(0, 300) }));

  // `ps -E` cannot read the environment of the Host and agent (they rewrite their process titles), so the rg sighting is the proof.
  for (const p of [native, wasm]) for (const c of p.calls) assert.ok(!/Tool not found|error/iu.test(c.text.slice(0, 80)), `Grep answered ${c.label}: ${c.text.slice(0, 200)}`);
  assert.ok(native.rgSightings.length > 0, "an rg process appeared under the app during the native-phase Grep calls");
  report.checks.push({ name: "an rg process ran under the app during Grep (native)", count: native.rgSightings.length });
  assert.equal(wasm.rgSightings.length, 0, `no rg process in the WASM phase: ${JSON.stringify(wasm.rgSightings)}`);
  report.checks.push({ name: "no rg process in the ORVLET_NATIVE_RIPGREP=off phase", count: 0 });

  const norm = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean).sort();
  let compared = 0;
  for (let i = 0; i < native.calls.length; i += 1) {
    const a = native.calls[i];
    const b = wasm.calls[i];
    assert.ok(/needle_row2834_|Found \d+ files|tree\/d\d+/u.test(a.text), `result ${i} (${a.label}) has matches: ${a.text.slice(0, 200)}`);
    assert.ok(a.text.length > 0 && b.text.length > 0);
    assert.deepEqual(norm(a.text), norm(b.text), `same lines for call ${i} (${a.label})`);
    compared += 1;
  }
  report.checks.push({ name: "native and WASM phases return the same result lines for every call", calls: compared });
  const med = (xs) => xs.slice().sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  const byLabel = {};
  for (const label of new Set(native.calls.map((c) => c.label))) {
    byLabel[label] = {
      nativeMs: native.calls.filter((c) => c.label === label).map((c) => c.ms),
      wasmMs: wasm.calls.filter((c) => c.label === label).map((c) => c.ms),
    };
  }
  report.summary = { byLabel, nativeMedianMs: med(native.calls.map((c) => c.ms)), wasmMedianMs: med(wasm.calls.map((c) => c.ms)), note: "ms = scripted-model tool round trip (agent Grep + Host overhead)" };
  for (const p of [native, wasm]) for (const c of p.calls) c.text = `${c.text.length} chars; first line: ${c.text.split("\n")[0].slice(0, 120)}`;
} catch (error) {
  report.errors.push(error.stack || String(error));
} finally {
  model.close();
  report.passed = report.errors.length === 0;
  await writeFile(join(output, "app-run.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
