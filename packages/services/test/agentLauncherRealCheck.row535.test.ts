// Row 535: real Check runs of the installed third-party agents against a local model endpoint,
// producing the recorded pass/fail matrix (specs/agent-launchers). Opt-in; needs a local
// OpenAI/Anthropic-compatible server (for example Ollama) with a small model:
//   ORVLET_TEST_AGENT_CHECK=1 ORVLET_TEST_AGENT_BASE=http://127.0.0.1:11435/v1 \
//   ORVLET_TEST_AGENT_MODEL=orvlet-test-llama1b \
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/agentLauncherRealCheck.row535.test.ts
// Setups and checks run under a throwaway HOME, so the user's real agent configs are untouched;
// the agents themselves are the real installed binaries, and a pass requires the proxy to have
// seen the challenged inference reach the model and the agent to print the exact token.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_LAUNCHER_TARGETS } from "@orvlet/shared/agent-launchers";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";

const enabled = process.env.ORVLET_TEST_AGENT_CHECK === "1";
const baseUrl = process.env.ORVLET_TEST_AGENT_BASE?.trim() || "http://127.0.0.1:11435/v1";
const model = process.env.ORVLET_TEST_AGENT_MODEL?.trim() || "orvlet-test-llama1b";

test("real Check matrix against the local endpoint", { skip: !enabled, timeout: 20 * 60_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-real-check-"));
  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    HERMES_HOME: join(home, ".hermes"),
    PI_CODING_AGENT_DIR: join(home, ".pi"),
  });
  const service = createAgentLauncherService({ env, stateDir: join(home, "state") });
  try {
    const listed = await service.list();
    const lines: string[] = [];
    let attempted = 0;
    for (const target of AGENT_LAUNCHER_TARGETS) {
      if (!target.checkable) continue;
      const state = listed.targets.find((entry) => entry.id === target.id);
      if (!state?.installed) {
        lines.push(`${target.title}: not installed — skipped`);
        continue;
      }
      attempted += 1;
      const protocol = target.protocols[0]!;
      const request = { targetId: target.id, endpoint: { baseUrl, protocol }, model } as const;
      // These four are the Tier-1 agents this run must prove. Any other installed agent is
      // attempted and recorded in the matrix, but a failure there (for example a locally broken
      // third-party install) is reported, not asserted away.
      const required = ["claude-code", "codex", "opencode", "pi"].includes(target.id);
      try {
        if (target.setup) {
          const preview = await service.previewSetup({ request });
          await service.applySetup({ request, beforeSha256: preview.beforeSha256 });
        }
        const record = await service.check({ request });
        lines.push(
          `${target.title}: ${record.result} (exit ${record.exitCode}, ${record.durationMs}ms` +
            `${record.result === "passed" ? "" : `, tail: ${(record.outputTail ?? "").replace(/\s+/g, " ").slice(-200)}`})`,
        );
        if (required) assert.equal(record.result, "passed", lines.at(-1));
      } catch (error) {
        if (!required) {
          lines.push(`${target.title}: error — ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        lines.push(`${target.title}: error — ${error instanceof Error ? error.message : String(error)}`);
        throw new Error(lines.join("\n"));
      }
    }
    console.log(`\nAgent Check matrix (endpoint ${baseUrl}, model ${model}):\n${lines.join("\n")}`);
    assert.ok(attempted > 0, "at least one installed checkable agent must be attempted");
  } finally {
    service.disposeAll();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
});
