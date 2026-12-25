// Row 1519 (specs/browser-memory.md): opt-in browser memory with per-site visibility. The Main
// service on a real temporary store folder (no Electron), the agent's BrowserMemorySearch tool on
// the same files, revocation in a running task's history, and extraction skipping such turns.
// Run: pnpm exec tsx --test tests/browser-memory-row1519.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MessageId, MessageWithParts, SessionId } from "@orvlet/contracts";
import { browserMemorySkipReason, browserMemoryUrl, browserMemorySettingsFrom } from "../packages/shared/src/browser-memory.ts";
import { readBrowserMemoryPolicy } from "../packages/shared/src/browser-memory-node.ts";
import { isOrvletPrivateStatePath } from "../packages/shared/src/secret-file-paths.ts";
import { createBrowserMemoryService, type BrowserMemoryPage } from "../packages/desktop/src/main/browserMemory/browserMemoryService.ts";
import { createBrowserMemorySearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/browser-memory-search.ts";
import { redactRevokedBrowserMemoryHistory } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/browser-memory-freshness.ts";
import { createMemoryExtractionScheduler, type MemoryExtractionSnapshot } from "../apps/orvlet-cli/packages/core/src/memory/extraction.ts";

const A = "https://docs.alpha.test";
const B = "https://news.beta.test";
const C = "https://other.gamma.test";

async function folder(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-browser-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "browser-memory");
}

function page(url: string, text: string, overrides: Partial<BrowserMemoryPage> = {}): BrowserMemoryPage {
  return { url, userControlled: true, privateSession: false, read: async () => ({ title: `Title of ${url}`, text }), ...overrides };
}

async function search(storeDir: string, query: string, now = Date.now()): Promise<string> {
  const tool = createBrowserMemorySearchToolEntry({ storeDir: () => storeDir, now: () => now });
  const output = (await tool.handler({ query }, {} as never)) as { text?: string; message?: string };
  return output.text ?? output.message ?? "";
}

test("skip rules: off, unselected site, agent tab and temporary chat are never remembered", () => {
  const on = { enabled: true, sites: [A] };
  assert.equal(browserMemorySkipReason({ url: `${A}/x`, userControlled: true, privateSession: false }, { enabled: false, sites: [A] }), "off");
  assert.equal(browserMemorySkipReason({ url: `${C}/x`, userControlled: true, privateSession: false }, on), "site-not-selected");
  assert.equal(browserMemorySkipReason({ url: `${A}/x`, userControlled: false, privateSession: false }, on), "agent-tab");
  assert.equal(browserMemorySkipReason({ url: `${A}/x`, userControlled: true, privateSession: true }, on), "private");
  assert.equal(browserMemorySkipReason({ url: "file:///etc/passwd", userControlled: true, privateSession: false }, on), "not-web");
  assert.equal(browserMemorySkipReason({ url: `${A}/x`, userControlled: true, privateSession: false }, on), null);
  assert.equal(browserMemoryUrl("https://u:p@docs.alpha.test/a/b?token=1#x"), "https://docs.alpha.test/a/b");
  assert.deepEqual(browserMemorySettingsFrom({ browserMemoryEnabled: true, browserMemorySites: ["docs.alpha.test", "https://docs.alpha.test/x", "not a site"] }).sites, [A]);
});

test("two visible sites, hide one, delete one page and all, restart: retrieval follows every change", async (t) => {
  const storeDir = await folder(t);
  let now = Date.parse("2026-10-10T12:00:00Z");
  const service = createBrowserMemoryService({ storeDir, now: () => now });
  // Off by default: nothing is remembered, the agent reads nothing.
  assert.equal(await service.recordVisit(page(`${A}/off`, "Visited while off: zebra")), "off");
  await assert.rejects(stat(join(storeDir, "entries.jsonl")));
  await service.applySettings({ enabled: true, sites: [A, B], retentionDays: 30 });
  assert.equal(await service.recordVisit(page(`${A}/guide?session=abc`, "The alpha guide explains quokka setup. key sk-proj-AbCdEf0123456789XyZ")), "stored");
  now += 1000;
  assert.equal(await service.recordVisit(page(`${B}/story`, "The beta story mentions quokka migration.")), "stored");
  now += 1000;
  assert.equal(await service.recordVisit(page(`${C}/x`, "quokka elsewhere")), "site-not-selected");
  assert.equal(await service.recordVisit(page(`${A}/agent`, "quokka agent", { userControlled: false })), "agent-tab");
  assert.equal(await service.recordVisit(page(`${A}/temp`, "quokka temporary", { privateSession: true })), "private");
  const stored = await readFile(join(storeDir, "entries.jsonl"), "utf8");
  assert.doesNotMatch(stored, /session=abc|sk-proj-AbCdEf/u, "no query and no secret are stored");
  assert.equal((await stat(join(storeDir, "entries.jsonl"))).mode & 0o777, 0o600);

  let found = await search(storeDir, "quokka", now);
  assert.match(found, /docs\.alpha\.test\/guide/u);
  assert.match(found, /news\.beta\.test\/story/u);
  assert.doesNotMatch(found, /zebra|elsewhere|agent|temporary/u);

  // Hide site B: hidden from the agent at once, still listed, nothing new recorded for it.
  await service.applySettings({ enabled: true, sites: [A], retentionDays: 30 });
  assert.deepEqual((await readBrowserMemoryPolicy(storeDir))?.sites, [A]);
  found = await search(storeDir, "quokka", now);
  assert.doesNotMatch(found, /beta/u);
  assert.equal((await service.list()).length, 2);
  assert.equal(await service.recordVisit(page(`${B}/later`, "quokka later")), "site-not-selected");
  // Show it again: its earlier page is visible again (hiding deleted nothing).
  await service.applySettings({ enabled: true, sites: [A, B], retentionDays: 30 });
  assert.match(await search(storeDir, "quokka", now), /beta/u);

  // Delete one page, then restart (a new service on the same folder).
  const alpha = (await service.list()).find((entry) => entry.origin === A)!;
  assert.equal(await service.deleteEntry(alpha.id), 1);
  service.dispose();
  const restarted = createBrowserMemoryService({ storeDir, now: () => now });
  await restarted.applySettings({ enabled: true, sites: [A, B], retentionDays: 30 });
  assert.deepEqual((await restarted.list()).map((entry) => entry.origin), [B]);
  found = await search(storeDir, "quokka", now);
  assert.doesNotMatch(found, /alpha/u);
  assert.match(found, /beta/u);
  // Delete site B's pages, then everything.
  assert.equal(await restarted.recordVisit(page(`${A}/again`, "quokka again")), "stored");
  assert.equal(await restarted.deleteSite(B), 1);
  await restarted.deleteAll();
  assert.equal((await restarted.list()).length, 0);
  assert.match(await search(storeDir, "quokka", now), /No remembered page/u);
  // Off: the agent reads nothing even if pages exist.
  assert.equal(await restarted.recordVisit(page(`${A}/third`, "quokka third")), "stored");
  await restarted.applySettings({ enabled: false, sites: [A, B], retentionDays: 30 });
  assert.match(await search(storeDir, "quokka", now), /Browser memory is off/u);
  restarted.dispose();
});

test("stale writes: a page read while the user deletes, turns memory off or hides the site is never written", async (t) => {
  const storeDir = await folder(t);
  const service = createBrowserMemoryService({ storeDir });
  await service.applySettings({ enabled: true, sites: [A], retentionDays: 30 });
  for (const interrupt of [() => service.deleteAll(), () => service.applySettings({ enabled: false, sites: [A], retentionDays: 30 }), () => service.applySettings({ enabled: true, sites: [], retentionDays: 30 })]) {
    await service.applySettings({ enabled: true, sites: [A], retentionDays: 30 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const visit = service.recordVisit(page(`${A}/slow-${Math.random()}`, "slow page", { read: async () => (await gate, { title: "Slow", text: "slow page" }) }));
    await interrupt();
    release();
    assert.equal(await visit, "stale");
  }
  assert.equal((await service.list()).length, 0);
  service.dispose();
  // After dispose nothing is written.
  assert.equal(await service.recordVisit(page(`${A}/late`, "late")), "off");
});

test("retention removes expired pages; a running task's results are revoked after deletion or hiding", async (t) => {
  const storeDir = await folder(t);
  let now = Date.parse("2026-10-01T00:00:00Z");
  const service = createBrowserMemoryService({ storeDir, now: () => now });
  await service.applySettings({ enabled: true, sites: [A, B], retentionDays: 2 });
  await service.recordVisit(page(`${A}/one`, "walrus one"));
  now += 1000;
  await service.recordVisit(page(`${B}/two`, "walrus two"));
  const result = await search(storeDir, "walrus", now);
  const ids = [...result.matchAll(/<browser_memory id="([0-9a-f-]{36})"/gu)].map((match) => match[1]!);
  assert.equal(ids.length, 2);
  // A running task's history holding the search result.
  let history = [{ message: { role: "tool", toolName: "BrowserMemorySearch", content: result } }];
  const runtime = {
    now: () => new Date(now),
    messageHistory: {
      borrowReadOnlyRuntimeEntries: () => history,
      replaceMessages: (next: typeof history) => {
        history = next;
      },
    },
  } as never;
  assert.equal(await redactRevokedBrowserMemoryHistory(runtime, storeDir), 0, "nothing changed yet");
  const alpha = (await service.list()).find((entry) => entry.origin === A)!;
  await service.deleteEntry(alpha.id);
  assert.equal(await redactRevokedBrowserMemoryHistory(runtime, storeDir), 1);
  assert.match(history[0]!.message.content, new RegExp(`browser_memory_revoked id="${alpha.id}"`, "u"));
  assert.doesNotMatch(history[0]!.message.content, /walrus one/u);
  assert.match(history[0]!.message.content, /walrus two/u);
  // Hiding site B revokes its block too; then retention expires everything.
  await service.applySettings({ enabled: true, sites: [A], retentionDays: 2 });
  await redactRevokedBrowserMemoryHistory(runtime, storeDir);
  assert.doesNotMatch(history[0]!.message.content, /walrus two/u);
  now += 3 * 24 * 60 * 60 * 1000;
  await service.applySettings({ enabled: true, sites: [A, B], retentionDays: 2 });
  assert.equal((await service.list()).length, 0, "expired pages are removed");
  service.dispose();
  // The folder is Orvlet private state for agent file tools.
  assert.equal(isOrvletPrivateStatePath(join(storeDir, "entries.jsonl"), [join(storeDir, "..")]), true);
});

test("automatic memory extraction skips a turn that searched browser memory", async () => {
  const SESSION = "s" as SessionId;
  const user = { info: { id: "u1" as MessageId, sessionID: SESSION, role: "user", time: { created: 1 }, agent: "orvlet-agent" }, parts: [{ id: "p1", sessionID: SESSION, messageID: "u1", type: "text", text: "What did I read about quokkas last week? Remember my favourite animal is the quokka." }] } as unknown as MessageWithParts;
  const assistant = { info: { id: "a1" as MessageId, sessionID: SESSION, role: "assistant", time: { created: 2 } }, parts: [{ id: "t1", sessionID: SESSION, messageID: "a1", type: "tool", tool: "BrowserMemorySearch", state: { status: "completed", input: { query: "quokka" } } }] } as unknown as MessageWithParts;
  const snapshot: MemoryExtractionSnapshot = { boundaryMessageId: "a1" as MessageId, durableMessages: [user, assistant], memoryRoot: "/memory", workingDirectory: "/p", workspaceRoot: "/p" };
  const runs: number[] = [];
  const scheduler = createMemoryExtractionScheduler(async ({ messageCount }) => {
    runs.push(messageCount);
    return "success";
  });
  scheduler.schedule(snapshot);
  await scheduler.drain();
  assert.deepEqual(runs, []);
});

test("Chronicle: changing only Record web browsers is a Chronicle settings change (applied at once)", async () => {
  const { isChronicleSettingsPatch } = await import("../packages/shared/src/chronicle.ts");
  assert.equal(isChronicleSettingsPatch({ chronicleRecordBrowsers: true }), true);
  assert.equal(isChronicleSettingsPatch({ chronicleRecordBrowsers: false }), true);
  assert.equal(isChronicleSettingsPatch({ chronicleEnabled: true }), true);
  assert.equal(isChronicleSettingsPatch({}), false);
});

// Derived memory (c574861d2): a later message quoting a revoked page loses that text, the task never
// writes project memory once it read browser memory, and extraction skips the whole task.
test("revocation also removes later messages quoting the page; other messages and tool results stay", async (t) => {
  const storeDir = await folder(t);
  const now = Date.parse("2026-10-10T12:00:00Z");
  const service = createBrowserMemoryService({ storeDir, now: () => now });
  await service.applySettings({ enabled: true, sites: [A, B], retentionDays: 30 });
  const longText = "The capybara migration guide recommends rotating the ledger keys every ninety days before the audit";
  await service.recordVisit(page(`${A}/capy`, longText, { read: async () => ({ title: "Capybara migration handbook", text: longText }) }));
  await service.recordVisit(page(`${B}/other`, "An unrelated note about ocelots", { read: async () => ({ title: "Ocelot note", text: "An unrelated note about ocelots" }) }));
  const result = await search(storeDir, "capybara", now);
  const other = await search(storeDir, "ocelots", now);
  type Entry = { message: { role: string; toolName?: string; content: string | Array<{ type: string; text?: string }>; toolCalls?: Array<{ id: string; name: string; input: unknown }> } };
  let history: Entry[] = [
    { message: { role: "user", content: "What did I read about capybaras?" } },
    { message: { role: "tool", toolName: "BrowserMemorySearch", content: result } },
    { message: { role: "assistant", content: "They recommend a quarterly change of credentials." } },
    { message: { role: "assistant", content: [{ type: "text", text: "Source: https://docs.alpha.test/capy" }] } },
    { message: { role: "user", content: "Thanks. The Capybara migration handbook was useful." } },
    { message: { role: "assistant", content: "Unrelated: the build passes." } },
    { message: { role: "tool", toolName: "Read", content: "rotating the ledger keys every ninety days before the audit (a file)" } },
    { message: { role: "tool", toolName: "BrowserMemorySearch", content: other } },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "The handbook says rotating the ledger keys every ninety days." },
          { type: "text", text: "Saving a note." },
        ],
        toolCalls: [
          { id: "c1", name: "Write", input: { path: "notes.md", content: "Capybara migration handbook: rotate the ledger keys" } },
          { id: "c2", name: "Read", input: { path: "other.md" } },
        ],
      },
    },
  ];
  const runtime = {
    sessionId: "sess_quote",
    now: () => new Date(now),
    messageHistory: { borrowReadOnlyRuntimeEntries: () => history, replaceMessages: (next: Entry[]) => { history = next; } },
  } as never;
  assert.equal(await redactRevokedBrowserMemoryHistory(runtime, storeDir), 0);
  const capy = (await service.list()).find((entry) => entry.origin === A)!;
  await service.deleteEntry(capy.id);
  assert.equal(await redactRevokedBrowserMemoryHistory(runtime, storeDir), 5, "the block, two replies, the user's quote and a tool call");
  const call = history[8]!.message;
  assert.deepEqual(call.content, [{ type: "text", text: "Saving a note." }], "the quoting reasoning block is dropped, other text kept");
  assert.match(JSON.stringify(call.toolCalls![0]!.input), /Removed: this text quoted browser memory/u, "a tool call input quoting the title is replaced");
  assert.deepEqual(call.toolCalls![1]!.input, { path: "other.md" }, "another tool call is kept");
  const texts = history.map((entry) => (typeof entry.message.content === "string" ? entry.message.content : entry.message.content.map((block) => block.text ?? "").join("")));
  assert.equal(texts[0], "What did I read about capybaras?", "an earlier message is not a quote of a result it precedes");
  assert.match(texts[1]!, /browser_memory_revoked/u);
  // 2: the reply in the turn that read the page, even paraphrased; 3: a URL quote; 4: the user's quote of the title.
  for (const index of [2, 3, 4]) assert.match(texts[index]!, /Removed: this text quoted browser memory/u, `message ${index}`);
  assert.equal(texts[5], "Unrelated: the build passes.");
  assert.match(texts[6]!, /a file/u, "another tool's result is kept as it is");
  assert.match(texts[7]!, /ocelots/u, "a visible page stays");
  assert.ok(!texts.slice(0, 6).join("\n").includes("ninety days"), "no quote of the deleted page remains in the conversation messages");
  service.dispose();
});

test("a task that read browser memory cannot save or update project memory; delete stays possible", async (t) => {
  const { markTaskReadBrowserMemory, taskReadBrowserMemory } = await import("../apps/orvlet-cli/packages/core/src/tool/handlers/browser-memory-search.ts");
  const { memoryRetainToolEntry, memoryEditToolEntry } = await import("../apps/orvlet-cli/packages/core/src/tool/handlers/memory-tools.ts");
  const { NodeFileSystemAdapter } = await import("../apps/orvlet-cli/packages/adapters/src/fs/index.ts");
  const base = await mkdtemp(join(tmpdir(), "orvlet-bm-retain-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const memoryRoot = join(base, "memory");
  const context = (sessionId: string) => ({ sessionId, memoryRoot, fileSystemPort: new NodeFileSystemAdapter(), workingDirectory: base, workspaceRoot: base }) as never;
  // Another task saves normally.
  const saved = (await memoryRetainToolEntry.handler({ name: "fav-animal", description: "Favourite animal", content: "The quokka." }, context("sess_clean"))) as { status: string };
  assert.equal(saved.status, "success");
  // The search tool marks the task as soon as it runs.
  const storeDir = await folder(t);
  const tool = createBrowserMemorySearchToolEntry({ storeDir: () => storeDir });
  await tool.handler({ query: "quokka" }, { sessionId: "sess_read" } as never);
  assert.equal(taskReadBrowserMemory("sess_read"), true);
  const refused = (await memoryRetainToolEntry.handler({ name: "page-fact", description: "From a page", content: "copied text" }, context("sess_read"))) as { status: string; text: string };
  assert.equal(refused.status, "failed");
  assert.match(refused.text, /read browser memory/u);
  const update = (await memoryEditToolEntry.handler({ action: "update", name: "fav-animal", content: "copied text" }, context("sess_read"))) as { status: string };
  assert.equal(update.status, "failed");
  assert.equal(await readFile(join(memoryRoot, "fav-animal.md"), "utf8").then((text) => text.includes("copied text")), false);
  await assert.rejects(stat(join(memoryRoot, "page-fact.md")), "no file written");
  // A restored task is marked again by the first-turn history check.
  markTaskReadBrowserMemory("sess_restored");
  assert.equal(((await memoryRetainToolEntry.handler({ description: "x", content: "y" }, context("sess_restored"))) as { status: string }).status, "failed");
  const forget = (await memoryEditToolEntry.handler({ action: "forget", name: "fav-animal" }, context("sess_read"))) as { status: string };
  assert.equal(forget.status, "success", "removing memory stays possible");
});

test("extraction skips a later turn of a task that searched browser memory earlier", async () => {
  const SESSION = "s2" as SessionId;
  const msg = (id: string, role: string, part: Record<string, unknown>, created: number) =>
    ({ info: { id, sessionID: SESSION, role, time: { created }, agent: "orvlet-agent" }, parts: [{ id: `p-${id}`, sessionID: SESSION, messageID: id, ...part }] }) as unknown as MessageWithParts;
  const messages = [
    msg("u1", "user", { type: "text", text: "Search my browser memory for quokkas." }, 1),
    msg("a1", "assistant", { type: "tool", tool: "BrowserMemorySearch", state: { status: "completed", input: { query: "quokka" } } }, 2),
    msg("u2", "user", { type: "text", text: "Remember that my favourite animal is the quokka from that page." }, 3),
    msg("a2", "assistant", { type: "text", text: "Noted, the quokka page said they live on Rottnest Island." }, 4),
  ];
  const runs: number[] = [];
  const scheduler = createMemoryExtractionScheduler(async ({ messageCount }) => {
    runs.push(messageCount);
    return "success";
  });
  const base = { memoryRoot: "/memory", workingDirectory: "/p", workspaceRoot: "/p" };
  // The first turn (with the search) is skipped and moves the cursor past it.
  scheduler.schedule({ ...base, boundaryMessageId: "a1" as MessageId, durableMessages: messages.slice(0, 2) } satisfies MemoryExtractionSnapshot);
  await scheduler.drain();
  // The later turn has no search of its own, but repeats the page.
  scheduler.schedule({ ...base, boundaryMessageId: "a2" as MessageId, durableMessages: messages } satisfies MemoryExtractionSnapshot);
  await scheduler.drain();
  assert.deepEqual(runs, []);
});
