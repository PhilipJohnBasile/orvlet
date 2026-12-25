// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skill-agent-references.test.ts
// specs/internal-references.md: skill:// reads a skill the Skill tool can load in this workspace,
// agent:// reads an agent profile offered to this task, and Grep searches task://, skill:// and
// agent:// references with the same scope as Read.
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionInfo, SkillPort } from "@orvlet/contracts";
import { parseInternalReference } from "@orvlet/shared/internal-references";
import { createGrepToolEntry, grepToolEntry } from "../src/tool/handlers/grep.ts";
import { createReadToolEntry } from "../src/tool/handlers/read.ts";
import type { AgentProfile } from "../src/subagent/profile.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const SKILL_TEXT = "---\nname: release-notes\n---\nWrite release notes.\nMention every breaking change.\nKeep it short.";

const skillPort: SkillPort = {
  discoverSkills: async () => ({ skills: [], diagnostics: [], totalDiscovered: 0 }),
  loadSkill: async (request) => {
    if (request.name !== "release-notes") throw new Error(`Unknown skill ${request.name}`);
    return {
      metadata: { name: "release-notes", description: "Notes", source: "project" } as never,
      content: SKILL_TEXT,
      baseDirectory: "/w/project/.orvlet/skills/release-notes",
      bytesRead: SKILL_TEXT.length,
      sizeBytes: SKILL_TEXT.length,
      truncated: false,
    };
  },
};

const profiles: AgentProfile[] = [
  {
    name: "reviewer",
    description: "Reviews diffs for bugs",
    source: "project",
    systemPrompt: "You review code. Report bugs with file and line.",
    tools: ["Read", "Grep"],
  } as AgentProfile,
];

function session(id: string, directory: string): SessionInfo {
  return { id, projectID: "p", taskType: "main", slug: id, directory, title: `Task ${id}`, version: "1", time: { created: 1, updated: 2 } } as unknown as SessionInfo;
}

function context(): ToolExecutionContext {
  const sessions = new Map([["sess_here", session("sess_here", "/w/project")], ["sess_other", session("sess_other", "/w/elsewhere")]]);
  return {
    sessionId: "sess_current",
    toolCallId: "call_1",
    workspaceRoot: "/w/project",
    workingDirectory: "/w/project",
    abortSignal: new AbortController().signal,
    skillPort,
    sessionStore: {
      getSession: async (id: string) => sessions.get(id) ?? null,
      messages: async () => [
        { info: { role: "user", id: "m1", time: { created: 1 } }, parts: [{ type: "text", text: "Please fix the flaky login test" }] },
      ],
    },
  } as unknown as ToolExecutionContext;
}

test("skill:// and agent:// parse, and bad names are refused", () => {
  assert.deepEqual(parseInternalReference("skill://release-notes"), { ok: true, reference: { kind: "skill", name: "release-notes" } });
  assert.deepEqual(parseInternalReference("agent://plugin:reviewer"), { ok: true, reference: { kind: "agent", name: "plugin:reviewer" } });
  for (const bad of ["skill://", "skill://../x", "agent://a/b", "skill://.hidden", "agent://a..b"]) {
    const parsed = parseInternalReference(bad);
    assert.equal(parsed.ok, false, bad);
  }
});

test("Read reads a skill of this workspace and an offered agent profile", async () => {
  const read = createReadToolEntry({ agentProfiles: profiles });
  const skill = (await read.handler({ file_path: "skill://release-notes" }, context())) as { content: string; filePath: string };
  assert.equal(skill.filePath, "skill://release-notes");
  assert.match(skill.content, /Mention every breaking change/u);
  assert.match(skill.content, /base directory \/w\/project\/\.orvlet\/skills\/release-notes/u);
  const agent = (await read.handler({ file_path: "agent://reviewer" }, context())) as { content: string };
  assert.match(agent.content, /# Agent profile: reviewer/u);
  assert.match(agent.content, /Tools: Read, Grep/u);
  assert.match(agent.content, /Report bugs with file and line/u);
  await assert.rejects(read.handler({ file_path: "skill://missing" }, context()), /No skill missing is available/u);
  await assert.rejects(read.handler({ file_path: "agent://nobody" }, context()), /No agent profile nobody/u);
  // Without offered profiles there is nothing to read.
  await assert.rejects(createReadToolEntry().handler({ file_path: "agent://reviewer" }, context()), /No agent profile reviewer/u);
});

test("Grep searches references with line numbers, counts and file lists", async () => {
  const grep = createGrepToolEntry({ agentProfiles: profiles });
  const content = (await grep.handler({ pattern: "breaking", path: "skill://release-notes", output_mode: "content" }, context())) as { content: string; numMatches: number };
  // Line numbers are those of the Read output of the reference (heading, blank line, then the file).
  assert.equal(content.content, "skill://release-notes:7:Mention every breaking change.");
  assert.equal(content.numMatches, 1);
  const withContext = (await grep.handler({ pattern: "breaking", path: "skill://release-notes", output_mode: "content", "-B": 1 }, context())) as { content: string };
  assert.equal(withContext.content.split("\n").length, 2);
  const count = (await grep.handler({ pattern: "bug", path: "agent://reviewer", output_mode: "count", "-i": true }, context())) as { content: string };
  assert.equal(count.content, "agent://reviewer:2");
  const files = (await grep.handler({ pattern: "flaky", path: "task://sess_here" }, context())) as { filenames: string[] };
  assert.deepEqual(files.filenames, ["task://sess_here"]);
  const none = (await grep.handler({ pattern: "nothing-here", path: "skill://release-notes" }, context())) as { filenames: string[]; numFiles: number };
  assert.deepEqual(none.filenames, []);
  assert.equal(none.numFiles, 0);
  // Scope is the same as Read: another workspace's task is not found.
  await assert.rejects(grep.handler({ pattern: "x", path: "task://sess_other" }, context()), /No task sess_other was found/u);
  // The default entry reads skills too (no profiles needed).
  const plain = (await grepToolEntry.handler({ pattern: "short", path: "skill://release-notes", output_mode: "count" }, context())) as { content: string };
  assert.equal(plain.content, "skill://release-notes:1");
});
