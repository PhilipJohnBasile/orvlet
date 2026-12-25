import assert from "node:assert/strict";
import test from "node:test";
import { parseConfigProvenanceArgs } from "@orvlet/contracts";
import { createCommandCenter } from "../src/command-center/create.ts";
import { parseSlashCommand, formatSlashCommandHelp } from "../src/command-center/slash-commands.ts";
import { routesToPromptCommandCenter } from "../src/prompt-command-center.ts";
import { localComposerCommand } from "../../tui/src/app-local-commands.ts";
const signal = new AbortController().signal;
const report = {
  version: 1,
  domain: "cli-runtime-config-startup",
  entries: [
    {
      key: "permission.mode",
      value: "build",
      state: "default",
      operation: "assigned",
      redacted: false,
      sources: [{ scope: "system", label: "System defaults" }],
    },
  ],
  diagnostics: [],
  files: [],
  truncated: false,
  totalEntries: 1,
};

test("debug-config is local in headless/TUI, wins builtin collision, preserves attachments and prefix/JSON grammar", async () => {
  let reads = 0,
    model = 0,
    custom = 0;
  const submit = createCommandCenter({
    getApp: async () =>
      ({
        readConfigProvenance: async () => {
          reads++;
          return report;
        },
        submitPrompt: async () => {
          model++;
          throw Error("model must not run");
        },
      }) as never,
    resumeApp: async () => {
      throw Error("unused");
    },
    hasSelectableModels: () => false,
    loadCustomCommand: async () => {
      custom++;
      throw Error("builtin must not load collision");
    },
  });
  assert.equal(await routesToPromptCommandCenter(parseSlashCommand("/debug-config")!, {}), true);
  assert.match(formatSlashCommandHelp("debug-config"), /startup/u);
  const result = await submit(
    {
      text: "/debug-config permission --json",
      attachments: [{ type: "image", path: "retained.png" }],
    } as never,
    { abortSignal: signal },
  );
  assert.equal(JSON.parse(result.response).entries[0].key, "permission.mode");
  assert.match(
    (await submit("/debug-config absent", { abortSignal: signal })).response,
    /No matching/u,
  );
  assert.equal((await submit("/debug-config --bad", { abortSignal: signal })).exitCode, 1);
  assert.equal(reads, 2);
  assert.equal(model, 0);
  assert.equal(custom, 0);
  const attachments = [{ id: 1, type: "file" as const, path: "keep", placeholder: "@keep" }];
  assert.equal(
    localComposerCommand("/debug-config permission @keep", attachments)?.replacement,
    "@keep",
  );
  assert.match(
    localComposerCommand("/debug-config --bad @keep", attachments)?.error ?? "",
    /Usage/u,
  );
  for (const args of ["--json --json", "a b", "--invalid", "x".repeat(1201)])
    assert.ok(parseConfigProvenanceArgs(args).error);
});

test("older/invalid clients refuse provenance instead of assigning System to flattened config", async () => {
  for (const value of [undefined, { ...report, version: 2 }]) {
    const submit = createCommandCenter({
      getApp: async () => ({ readConfigProvenance: async () => value }) as never,
      resumeApp: async () => {
        throw Error("unused");
      },
    });
    const result = await submit("/debug-config", { abortSignal: signal });
    assert.equal(result.exitCode, 1);
    assert.match(result.response, /unavailable/u);
  }
});
