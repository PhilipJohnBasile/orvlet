// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/browser-site-approvals-row1771.test.ts
// Row 1771 (specs/browser-use.md, "Per-site approvals"): the first time the agent acts on an external
// site the user picks Allow once, Always allow (saved per site and subdomain, revocable in Settings) or
// Deny; local dev servers and project files need no approval; clicks and typing on external pages are
// re-checked by the safety reviewer in every permission mode. Real executor, permission service,
// option builder and broker; the browser, the model and the settings folder are fakes or temporary.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import {
  DEFAULT_BROWSER_AGENT_PERMISSIONS,
  removeBrowserAgentSite,
  parseBrowserAgentPermissionsText,
  resolveBrowserAgentSetting,
  serializeBrowserAgentPermissions,
  browserWriteStepOf,
} from "@orvlet/shared/browser-agent-permissions";
import { BrowserSiteActivity } from "../../core/src/permission/browser-site-activity.ts";
import { forgetUrlProvenance, observeProvenanceText } from "../../core/src/tool/url-provenance.ts";
import { executor, withLayout } from "../../core/test/support-perms2-harness.ts";
import { reviewExternalWriteStep } from "../src/app/node-repl-browser-agent-permissions.ts";
import { executeRequest } from "../src/app/node-repl-browser-broker.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";

const JS = "mcp__node_repl__js";
const cell = (url: string, extra = "") => `const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
await tab.goto(${JSON.stringify(url)});
${extra}nodeRepl.write(await tab.title());
`;

async function withHome(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-site-home-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

const sitesFile = (home: string) => join(home, ".orvlet", "cli", "browser-agent-permissions.json");
const readSites = async (home: string) => {
  const parsed = parseBrowserAgentPermissionsText(await readFile(sitesFile(home), "utf8").catch(() => undefined));
  return parsed.ok ? parsed.permissions : undefined;
};

function answerWith(optionId: string) {
  return (request: PermissionBrokerRequest) => {
    const options = buildProtocolPermissionOptions({
      toolName: request.toolName,
      input: request.input,
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.suggestedPermissionUpdates ? { suggestedPermissionUpdates: request.suggestedPermissionUpdates } : {}),
      ...(request.browserSiteOrigin ? { browserSiteOrigin: request.browserSiteOrigin } : {}),
    });
    return v4AnswerToPermissionResponse({ optionId }, options, request.toolName, request.browserSiteOrigin);
  };
}

test("the first-time prompt on an external site offers Allow once, Always allow and Deny; the origin comes from the request, not the answer", () => {
  const options = buildProtocolPermissionOptions({ toolName: JS, input: { code: cell("https://docs.example.com/guide") }, browserSiteOrigin: "https://docs.example.com" });
  assert.deepEqual(options.map((option) => option.name), [
    "Allow once",
    "Always allow in this project",
    "Allow browser steps on docs.example.com in this task",
    "Always allow docs.example.com",
    "Deny",
  ]);
  const always = options.find((option) => option.optionId === "allowSiteAlways")!;
  assert.match(always.description ?? "", /subdomains.*Settings > Browser/u);
  const response = v4AnswerToPermissionResponse({ optionId: "allowSiteAlways" }, options, JS, "https://docs.example.com");
  assert.deepEqual(response.browserSiteAlwaysAllow, { origin: "https://docs.example.com" });
  // Without a server-computed origin the choice degrades to a single approval.
  const forged = v4AnswerToPermissionResponse({ optionId: "allowSiteAlways" }, options, JS, undefined);
  assert.equal(forged.browserSiteAlwaysAllow, undefined);
  assert.equal(forged.reason, "Approved once");
});

test("Always allow is saved per site, covers its subdomains, shows in Settings and is revoked by removing it", async () => {
  await withHome(async (home) => {
    await withLayout(async (layout) => {
      // The user named the address, so the prompt may offer site choices (an address the model built
      // itself asks with Allow once and Deny only, specs/url-provenance-admission.md).
      observeProvenanceText("session", "Open https://docs.example.com/guide for me", "user");
      const first = executor(layout, { mode: "build", answer: answerWith("allowSiteAlways") });
      const firstResult = await first.run(JS, { code: cell("https://docs.example.com/guide") });
      assert.equal(firstResult.success, true, JSON.stringify({ origin: first.requests[0]?.browserSiteOrigin, policy: first.requests[0]?.optionsPolicy }));
      assert.equal(first.requests.length, 1, "asked the first time");
      assert.equal(first.requests[0]!.browserSiteOrigin, "https://docs.example.com");
      const saved = await readSites(home);
      assert.deepEqual(saved?.sites, { "docs.example.com": { browse: "allow" } }, "saved for the site Settings lists");
      assert.equal(resolveBrowserAgentSetting(saved!, "browse", "api.docs.example.com"), "allow", "a subdomain is covered");
      assert.equal(resolveBrowserAgentSetting(saved!, "browse", "example.com"), "ask", "its parent is not");
      // A later task (a fresh permission service) is not asked about that site or its subdomains.
      const later = executor(layout, { mode: "build", answer: () => ({ decision: "deny", reason: "no" }) });
      const other = await later.run(JS, { code: cell("https://docs.example.com/other") });
      assert.equal(other.success, true, `${JSON.stringify(later.requests.map((request) => request.reason))}`);
      assert.equal((await later.run(JS, { code: cell("https://api.docs.example.com/v1") })).success, true);
      assert.equal(later.requests.length, 0);
      // Another site still asks.
      await later.run(JS, { code: cell("https://elsewhere.example.net/") });
      assert.equal(later.requests.length, 1);
      // Revoking it in Settings (removing the site's exception) makes it ask again.
      await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
      await writeFile(sitesFile(home), serializeBrowserAgentPermissions(removeBrowserAgentSite(saved!, "docs.example.com")));
      const revoked = executor(layout, { mode: "build", answer: () => ({ decision: "deny", reason: "no" }) });
      await revoked.run(JS, { code: cell("https://docs.example.com/guide") });
      assert.equal(revoked.requests.length, 1, "asks again after the exception was removed");
      forgetUrlProvenance("session");
    });
  });
});

test("Allow once and Deny leave no saved site", async () => {
  await withHome(async (home) => {
    await withLayout(async (layout) => {
      const once = executor(layout, { mode: "build", answer: answerWith("allow_once") });
      assert.equal((await once.run(JS, { code: cell("https://docs.example.com/guide") })).success, true);
      assert.equal(await readSites(home).then((value) => Object.keys(value?.sites ?? {}).length), 0);
      const denied = executor(layout, { mode: "build", answer: answerWith("deny") });
      assert.equal((await denied.run(JS, { code: cell("https://docs.example.com/guide") })).success, false);
      assert.equal(await readSites(home).then((value) => Object.keys(value?.sites ?? {}).length), 0);
      assert.equal(denied.mcpCalls.length, 0, "nothing ran after Deny");
    });
  });
});

test("local dev servers need no approval in Ask before changes and Edit automatically; an explicit setting still wins", async () => {
  await withHome(async (home) => {
    await withLayout(async (layout) => {
      for (const mode of ["build", "edit"] as const) {
        const run = executor(layout, { mode, answer: () => ({ decision: "deny", reason: "no" }) });
        for (const url of ["http://localhost:5173/", "http://127.0.0.1:3000/app", "http://[::1]:8080/", "http://app.localhost:3000/"]) {
          assert.equal((await run.run(JS, { code: cell(url) })).success, true, `${mode} ${url}`);
        }
        assert.equal(run.requests.length, 0, mode);
        await run.run(JS, { code: cell("https://example.com/") });
        assert.equal(run.requests.length, 1, `${mode}: an external site asks`);
      }
      // The user can still make a host ask: an exception for localhost set to Requires approval.
      await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
      await writeFile(
        sitesFile(home),
        serializeBrowserAgentPermissions({ ...DEFAULT_BROWSER_AGENT_PERMISSIONS, sites: { localhost: { browse: "ask" } } }),
      );
      const strict = executor(layout, { mode: "build", answer: () => ({ decision: "deny", reason: "no" }) });
      await strict.run(JS, { code: cell("http://localhost:5173/") });
      assert.equal(strict.requests.length, 1);
    });
  });
});

test("files of the project need no approval; a file outside it, through a symbolic link, or mixed with an outside site asks", async () => {
  await withHome(async () => {
    await withLayout(async (layout) => {
      await writeFile(join(layout.project, "index.html"), "<h1>hi</h1>");
      await mkdir(join(layout.project, "docs"), { recursive: true });
      await writeFile(join(layout.project, "docs", "a b.html"), "<h1>a</h1>");
      await writeFile(join(layout.outside, "secret.html"), "<h1>x</h1>");
      await symlink(join(layout.outside, "secret.html"), join(layout.project, "link.html"));
      const run = executor(layout, { mode: "build", answer: () => ({ decision: "deny", reason: "no" }) });
      assert.equal((await run.run(JS, { code: cell(`file://${join(layout.project, "index.html")}`) })).success, true);
      assert.equal((await run.run(JS, { code: cell(`file://${join(layout.project, "docs", "a%20b.html")}`) })).success, true);
      assert.equal(run.requests.length, 0, "project files ran without asking");
      for (const code of [
        cell(`file://${join(layout.outside, "secret.html")}`),
        cell(`file://${join(layout.project, "link.html")}`),
        cell(`file://${join(layout.project, "..", "outside", "secret.html")}`),
        cell(`file://${join(layout.project, "index.html")}`, `await tab.goto("https://example.com/");\n`),
      ]) {
        const before = run.requests.length;
        await run.run(JS, { code });
        assert.equal(run.requests.length, before + 1, code.split("\n")[2]);
      }
    });
  });
});

// ── The safety reviewer re-checks clicks and typing on external pages ──

function writeHarness(origin: string | undefined, approver: { allowed: boolean; reason?: string } | "none" = { allowed: true }) {
  const activity = new BrowserSiteActivity();
  const reviewed: Array<{ kind: string; origin: string; step: string }> = [];
  if (approver !== "none") {
    activity.registerAccountActionApprover("sess_runtime", {
      mode: "yolo",
      ask: async () => true,
      review: async (prompt) => {
        reviewed.push({ kind: prompt.kind, origin: prompt.origin, step: prompt.step });
        return { allowed: approver.allowed, reason: approver.reason ?? "ok" };
      },
    });
  }
  if (origin) activity.recordCommandResult("sess_runtime", { method: "getState" }, { ok: true, state: { url: `${origin}/page` } } as never);
  return { activity, reviewed };
}

const review = (harness: ReturnType<typeof writeHarness>, command: { method: string; [key: string]: unknown }, mode: string) =>
  reviewExternalWriteStep({
    command,
    sessionId: "sess_runtime",
    ownerSessionId: "sess_runtime",
    activity: harness.activity,
    signal: new AbortController().signal,
    reviewerMode: async () => mode,
  });

test("which commands are click or typing steps", () => {
  for (const command of [
    { method: "click", ref: "r" },
    { method: "fill", ref: "r", value: "x" },
    { method: "type", text: "x" },
    { method: "press", key: "Enter" },
    { method: "select", ref: "r", values: ["a"] },
    { method: "playwright", action: { name: "locator", selector: "a", operation: "click" } },
    { method: "playwright", action: { name: "locator", selector: "a", operation: "fill", value: "x" } },
  ]) {
    assert.ok(browserWriteStepOf(command), command.method);
  }
  for (const command of [{ method: "snapshot" }, { method: "navigate", url: "https://a.test" }, { method: "playwright", action: { name: "locator", selector: "a", operation: "textContent" } }]) {
    assert.equal(browserWriteStepOf(command), undefined, command.method);
  }
});

test("with the reviewer on automatically, a click or typing on an external page is reviewed in every permission mode", async () => {
  const click = { method: "click", ref: "r" };
  for (const mode of ["auto_low_risk", "auto_review"]) {
    const harness = writeHarness("https://shop.example.com");
    await review(harness, click, mode);
    assert.deepEqual(harness.reviewed, [{ kind: "agent-write", origin: "https://shop.example.com", step: "click" }], mode);
  }
  const typed = writeHarness("https://shop.example.com");
  await review(typed, { method: "fill", ref: "r", value: "hello" }, "auto_review");
  assert.equal(typed.reviewed[0]?.step, "type text");
  // Off and Suggest leave it to the js call's own approval; reads are never reviewed.
  for (const mode of ["off", "suggest"]) {
    const harness = writeHarness("https://shop.example.com");
    await review(harness, click, mode);
    assert.deepEqual(harness.reviewed, [], mode);
  }
  const read = writeHarness("https://shop.example.com");
  await review(read, { method: "snapshot" }, "auto_review");
  assert.deepEqual(read.reviewed, []);
});

test("local dev servers are not external; a refused step does not run and says why; no way to review refuses the step", async () => {
  const local = writeHarness("http://localhost:5173");
  await review(local, { method: "click", ref: "r" }, "auto_review");
  assert.deepEqual(local.reviewed, []);
  const refused = writeHarness("https://shop.example.com", { allowed: false, reason: "Denied by auto-review (high risk): it submits a payment." });
  await assert.rejects(review(refused, { method: "click", ref: "r" }, "auto_review"), /The click on shop\.example\.com was not allowed \(Denied by auto-review \(high risk\): it submits a payment\.\)\. It was not run\./u);
  await assert.rejects(review(writeHarness("https://shop.example.com", "none"), { method: "click", ref: "r" }, "auto_low_risk"), /needs the safety reviewer/u);
  // An unknown tab origin counts as external.
  const unknown = writeHarness(undefined);
  await review(unknown, { method: "click", ref: "r" }, "auto_review");
  assert.equal(unknown.reviewed.length, 1);
});

test("the broker applies the review before the command reaches the page", async () => {
  const activity = new BrowserSiteActivity();
  const executed: string[] = [];
  const reviewed: string[] = [];
  activity.registerAccountActionApprover("sess_runtime", {
    mode: "yolo",
    ask: async () => true,
    review: async (prompt) => {
      reviewed.push(prompt.step);
      return { allowed: prompt.step !== "type text", reason: "not typing here" };
    },
  });
  const port = {
    list: async () => [],
    execute: async (input: { command: { method: string } }) => {
      executed.push(input.command.method);
      return { ok: true, elapsedMs: 0, state: { url: "https://shop.example.com/cart", title: "", canGoBack: false, canGoForward: false } };
    },
  };
  const run = (command: object, mode = "auto_review") =>
    executeRequest(
      { id: crypto.randomUUID(), op: "execute", runtimeScope: "main", token: "x".repeat(64), sessionId: "sess_runtime", browserId: "iab", browserGeneration: 0, command } as never,
      port as never,
      new AbortController().signal,
      activity,
      undefined,
      async () => ({ layers: [] }),
      async () => ({ permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS }),
      async () => mode,
    );
  await run({ method: "getState" });
  await run({ method: "click", ref: "buy" });
  await assert.rejects(run({ method: "fill", ref: "name", value: "Ada" }), /not allowed \(not typing here\)/u);
  await run({ method: "click", ref: "off" }, "off");
  assert.deepEqual(executed, ["getState", "click", "click"], "the refused step never reached the page");
  assert.deepEqual(reviewed, ["click", "type text"]);
});

// ── The reviewer can really answer the re-check ──

import { classifyApprovalReviewerHardLimit } from "../../core/src/permission/reviewer/hard-limits.ts";
import { ApprovalReviewerSettingsReader, startApprovalReview } from "../src/orvlet-protocol/approval-reviewer.ts";
import { V4InteractionRegistry, type V4InteractionAnswer } from "../src/orvlet-protocol-v4/interaction-registry.ts";

test("a click on an outside page is not a reviewer hard limit, and an approve verdict allows it through the registry", async () => {
  const input = { accountAction: { kind: "agent-write", origin: "https://shop.example.com", target: "", step: "click" } };
  assert.equal(classifyApprovalReviewerHardLimit({ toolName: "BrowserWriteAction", input, riskLevel: "medium", optionsPolicy: "reviewed-step" }).limited, false);
  assert.equal(
    classifyApprovalReviewerHardLimit({ toolName: "BrowserAccountAction", input, riskLevel: "high", optionsPolicy: "account-action" }).limited,
    true,
    "account steps stay with the user",
  );
  const dir = await mkdtemp(join(tmpdir(), "orvlet-write-review-"));
  try {
    const path = join(dir, "approval-reviewer.json");
    await writeFile(path, JSON.stringify({ version: 1, mode: "auto_review" }));
    const registry = new V4InteractionRegistry();
    const verdict = { decision: "approve" as const, risk: "low" as const, reason: "Opens a product page." };
    const context = {
      v4Interactions: registry,
      sessions: new Map([["sess_1", { traceContext: { traceId: "t" }, app: { runtime: { reviewApprovalRequest: async () => ({ kind: "approve", verdict }), appendEvent: async () => undefined } } }]]),
    } as never;
    const request = {
      requestId: "perm_w1",
      sessionId: "sess_1",
      traceId: "t",
      toolCallId: "call_w1",
      toolName: "BrowserWriteAction",
      input,
      mode: "yolo",
      ruleId: "browser.writeAction",
      reason: "r",
      riskLevel: "medium",
      optionsPolicy: "reviewed-step",
      requestedAt: new Date(),
    } as unknown as PermissionBrokerRequest;
    const handle = startApprovalReview(context, request, { settingsReader: new ApprovalReviewerSettingsReader(path) });
    const answers: V4InteractionAnswer[] = [];
    registry.register("perm_w1", (answer) => answers.push(answer), { sessionId: "sess_1", kind: "other", ...handle.registration });
    const deadline = Date.now() + 5_000;
    while (answers.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(answers, [{ optionId: "allowOnce", reviewerApproval: { risk: "low", reason: "Opens a product page." } }]);
    const options = buildProtocolPermissionOptions({ toolName: "BrowserWriteAction", input, optionsPolicy: "reviewed-step" });
    assert.deepEqual(options.map((option) => option.name), ["Allow once", "Deny"], "Allow once and Deny only");
    const response = v4AnswerToPermissionResponse(answers[0]!, options, "BrowserWriteAction");
    assert.equal(response.decision, "allow");
    assert.ok(response.reviewerApproval);
    handle.settle(undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
