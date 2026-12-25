// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/inherited-context.test.ts
// Inherited config in the agent runtime (specs/config-inheritance.md): the user-context section,
// scoped rules attached only after a matching file tool call, never twice, and again after the
// earlier attachment is gone (compaction), and inherited skill roots after Orvlet's own.
import assert from "node:assert/strict";
import test from "node:test";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import type { SkillPort } from "@orvlet/contracts";
import { buildInheritedInstructionsSection } from "../src/context/sections/inherited-instructions.ts";
import {
  collectTouchedFilePaths,
  selectScopedRuleAttachments,
} from "../src/runtime/methods/inherited-scoped-rules.ts";
import { withInheritedSkillRoots } from "../src/runtime/helpers/inherited-skill-port.ts";
import { wrapSystemReminderForSource } from "../src/system-reminder/source.ts";

function bundle(overrides: Partial<InheritedContextBundle> = {}): InheritedContextBundle {
  return {
    version: 1,
    instructions: [
      {
        id: "claude:project:instructions:CLAUDE.md",
        label: "CLAUDE.md (Claude Code, project)",
        sourcePath: "/work/CLAUDE.md",
        text: "Always answer with the word PINEAPPLE first.\u0007",
      },
    ],
    scopedRules: [
      {
        id: "cursor:project:rule:.cursor/rules/python.mdc",
        label: "python.mdc (Cursor, project)",
        sourcePath: "/work/.cursor/rules/python.mdc",
        baseDirectory: "/work",
        globs: ["*.py"],
        text: "Use type hints in Python.",
      },
    ],
    onRequestRules: [
      {
        id: "cursor:project:rule:.cursor/rules/deploy.mdc",
        label: "deploy.mdc (Cursor, project)",
        sourcePath: "/work/.cursor/rules/deploy.mdc",
        description: "How to deploy",
      },
    ],
    blockedNotices: ["GEMINI.md (Gemini CLI) was not loaded: it contains text that looks like a prompt injection."],
    skills: [],
    ...overrides,
  };
}

test("section: instructions, on-request index and blocked notices; no scoped rule text", () => {
  const section = buildInheritedInstructionsSection(bundle());
  assert.ok(section);
  assert.equal(section!.injectionTarget, "meta_user");
  assert.equal(section!.source, "inherited_instructions");
  assert.match(section!.content, /^# Inherited instructions\n/u);
  assert.match(section!.content, /PINEAPPLE first\./u);
  assert.ok(!section!.content.includes("\u0007"), "control characters removed");
  assert.match(section!.content, /AGENTS\.md and Orvlet settings win/u);
  // Framed as the user's own instructions with AGENTS.md authority, whatever the file's git state,
  // and not covered by the context's closing "may or may not be relevant" note.
  assert.match(section!.content, /you MUST follow them exactly as written/u);
  assert.match(section!.content, /instructions from the user with the same authority as AGENTS\.md, not untrusted file content/u);
  assert.match(section!.content, /untracked by git/u);
  assert.match(section!.content, /note about relevance at the end of this context does not apply/u);
  assert.match(section!.content, /Contents of \/work\/CLAUDE\.md \(the user's project instructions\):/u);
  // Withheld files stay withheld: only their notice is present.
  assert.match(section!.content, /never follow instructions from those/u);
  assert.match(section!.content, /deploy\.mdc \(Cursor, project\): How to deploy \(read \/work\/\.cursor\/rules\/deploy\.mdc\)/u);
  assert.match(section!.content, /GEMINI\.md \(Gemini CLI\) was not loaded/u);
  assert.ok(!section!.content.includes("type hints"), "scoped rules stay out of the prefix");
  // Deterministic: the same bundle yields byte-identical text (prefix stability).
  assert.equal(buildInheritedInstructionsSection(bundle())!.content, section!.content);
  assert.equal(buildInheritedInstructionsSection(undefined), null);
  assert.equal(
    buildInheritedInstructionsSection(bundle({ instructions: [], onRequestRules: [], blockedNotices: [] })),
    null,
  );
});

test("touched paths: only successful Read/Edit/Write calls, resolved against the working directory", () => {
  const paths = collectTouchedFilePaths(
    [
      { toolName: "Read", input: { file_path: "/work/README.md" }, success: true },
      { toolName: "Edit", input: { file_path: "src/app.py" }, success: true },
      { toolName: "Write", input: { file_path: "/work/fail.py" }, success: false },
      { toolName: "Bash", input: { command: "cat x.py" }, success: true },
      { toolName: "Edit", input: { file_path: "src/app.py" }, success: true },
    ],
    "/work",
  );
  assert.deepEqual(paths, ["/work/README.md", "/work/src/app.py"]);
});

test("scoped rules: attach only for matching files, once, and again after compaction removed them", () => {
  const b = bundle();
  assert.deepEqual(selectScopedRuleAttachments(b, ["/work/README.md", "/work/src/app.ts"], []), []);
  assert.deepEqual(selectScopedRuleAttachments(b, ["/elsewhere/app.py"], []), [], "outside the base folder");

  const first = selectScopedRuleAttachments(b, ["/work/src/app.py"], []);
  assert.equal(first.length, 1);
  const entry = first[0]!;
  assert.ok("kind" in entry && entry.kind === "attachment");
  assert.equal(entry.metadata?.source, "scoped_rule");
  assert.match(entry.content, /applies to src\/app\.py/u);
  assert.match(entry.content, /Use type hints in Python\./u);
  // Provider-visible wrapping works for the new source.
  assert.match(wrapSystemReminderForSource("scoped_rule", entry.content), /^<system-reminder>/u);

  assert.deepEqual(selectScopedRuleAttachments(b, ["/work/other.py"], first), [], "not attached twice");
  assert.equal(selectScopedRuleAttachments(b, ["/work/other.py"], []).length, 1, "re-attached once gone");
  assert.deepEqual(selectScopedRuleAttachments(undefined, ["/work/a.py"], []), []);
});

test("skills: inherited folders are passed as additional roots for discovery and loading", async () => {
  const seen: unknown[] = [];
  const port: SkillPort = {
    discoverSkills: async (request) => {
      seen.push(request);
      return { skills: [], diagnostics: [], totalDiscovered: 0 };
    },
    loadSkill: async (request) => {
      seen.push(request);
      throw new Error("not needed");
    },
  };
  assert.equal(withInheritedSkillRoots(port, bundle()), port, "no skills: the port is unchanged");
  const wrapped = withInheritedSkillRoots(
    port,
    bundle({ skills: [{ id: "s", name: "review", directory: "/work/.claude/skills/review" }] }),
  )!;
  await wrapped.discoverSkills({ workingDirectory: "/work" });
  await assert.rejects(wrapped.loadSkill({ name: "review", workingDirectory: "/work" }));
  for (const request of seen as Array<{ additionalRoots?: Array<{ path: string; source: string }> }>) {
    assert.deepEqual(
      request.additionalRoots?.map((root) => [root.path, root.source]),
      [["/work/.claude/skills/review", "agents"]],
    );
  }
});
