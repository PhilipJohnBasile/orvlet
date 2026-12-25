// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/outbound-sensitive-guard-row1814.test.ts
// Row 1814 (specs/outbound-sensitive-guard.md): card numbers and government IDs are never sent by
// the agent; health and personal-finance details only when the user's own words instruct the send.
import assert from "node:assert/strict";
import test from "node:test";
import { findOutboundSensitive, reviewOutboundTexts } from "@orvlet/shared/outbound-sensitive-guard";
import { outboundSensitiveRefusal } from "../src/tool/executor/outbound-sensitive-permission.ts";
import { forgetUrlProvenance, observeProvenanceText } from "../src/tool/url-provenance.ts";
import { executor, errorText, withLayout } from "./support-perms2-harness.ts";

const VISA = "4111 1111 1111 1111";
const SSN = "078-05-1120";

test("detection: cards, government IDs, health and finance details; ordinary text passes", () => {
  const kinds = (text: string) => findOutboundSensitive(text).map((finding) => finding.kind);
  assert.deepEqual(kinds(`Card ${VISA} exp 12/30`), ["card"]);
  assert.deepEqual(kinds(`My SSN is ${SSN}`), ["government-id"]);
  assert.deepEqual(kinds("NI number AB 12 34 56 C"), ["government-id"]);
  assert.deepEqual(kinds("SIN 046 454 286"), ["government-id"]);
  assert.deepEqual(kinds("passport number: X1234567"), ["government-id"]);
  assert.ok(kinds("I was diagnosed with type 2 diabetes").includes("health"));
  assert.ok(kinds("my salary is $85,000 and my credit score is 700").includes("finance"));
  assert.ok(kinds("IBAN DE89 3704 0044 0532 0130 00").includes("finance"));
  assert.deepEqual(kinds("Meeting moved to 3pm; order 4111 is shipped. Version 1.2.3."), []);
  const excerpt = findOutboundSensitive(`pay with ${VISA}`)[0]!.excerpt;
  assert.equal(excerpt, "a card number ending 1111", "the full number is never shown");
});

test("health and finance details need the user's own instruction to send", () => {
  const body = "Hi Dr. Lee, I was diagnosed with type 2 diabetes last year.";
  assert.ok(reviewOutboundTexts([body], "")?.withheld.length, "no instruction: withheld");
  assert.ok(reviewOutboundTexts([body], "Summarize my files")?.withheld.length, "no send in the user's words: withheld");
  assert.equal(reviewOutboundTexts([body], "Email Dr. Lee that I was diagnosed with type 2 diabetes last year"), undefined);
  // The model adds a figure the user never gave: that detail is withheld.
  const added = reviewOutboundTexts(["My salary is $85,000."], "Send my landlord a note that my salary is high enough");
  assert.ok(added?.withheld.length, "the model added a figure the user never wrote");
  assert.equal(reviewOutboundTexts(["My salary is $85,000."], "Send my landlord a note that my salary is $85000"), undefined, "the figure matches without commas");
  const figure = reviewOutboundTexts(["My salary is $85,000."], "Send my landlord a note that my salary is $90,000");
  assert.ok(figure?.withheld.length, "a figure the user did not write is withheld");
  // Cards and IDs are blocked whatever the user said.
  const card = reviewOutboundTexts([`Card ${VISA}`], `Send my card ${VISA} to the shop`);
  assert.equal(card?.blocked.length, 1);
});

test("MCP send tools, account mail and Slack, typed text and browser form entries are checked; reads are not", () => {
  const session = "outbound-session";
  try {
    assert.match(outboundSensitiveRefusal(session, "mcp__chat__send_message", { text: `card ${VISA}` }) ?? "", /a card number ending 1111/u);
    assert.match(
      outboundSensitiveRefusal(session, "AccountWrite", { operation: "mail_send", account: "work", to: ["a@example.com"], subject: "Hi", body: `SSN ${SSN}` }) ?? "",
      /a government ID ending 1120/u,
    );
    assert.match(outboundSensitiveRefusal(session, "AccountWrite", { operation: "slack_post", account: "w", channel: "C1", text: `my SSN ${SSN}` }) ?? "", /government ID/u);
    assert.equal(outboundSensitiveRefusal(session, "AccountWrite", { operation: "files_write", path: "notes.txt", content: `SSN ${SSN}` }), undefined);
    assert.match(outboundSensitiveRefusal(session, "computer_use_type_text", { app: "Mail", text: `card ${VISA}` }) ?? "", /card number/u);
    assert.equal(outboundSensitiveRefusal(session, "mcp__notes__list", { text: `card ${VISA}` }), undefined, "not a send tool");
    assert.equal(outboundSensitiveRefusal(session, "Read", { file_path: "x" }), undefined);
    const cell = `const browser = await agent.browsers.get("iab");\nconst tab = await browser.tabs.selected();\nawait tab.playwright.getByLabel("Message").fill(${JSON.stringify(`card ${VISA}`)});\n`;
    assert.match(outboundSensitiveRefusal(session, "mcp__node_repl__js", { code: cell }) ?? "", /a card number ending 1111/u);
    // The health case through the same entry point, with the user's instruction recorded.
    observeProvenanceText(session, "Email my doctor that I was diagnosed with type 2 diabetes", "user");
    assert.equal(outboundSensitiveRefusal(session, "mcp__chat__send_message", { text: "I was diagnosed with type 2 diabetes." }), undefined);
    assert.match(outboundSensitiveRefusal(session, "mcp__chat__send_message", { text: "My salary is $85,000 and I take 40 mg of statins." }) ?? "", /Withheld/u);
  } finally {
    forgetUrlProvenance(session);
  }
});

test("the executor refuses the send in every mode, shows what was withheld and sends nothing", async () => {
  await withLayout(async (layout) => {
    for (const mode of ["build", "edit", "yolo", "turbo"] as const) {
      const run = executor(layout, { mode, rules: { version: 1, allow: [{ toolName: "mcp__chat__send_message" }] } });
      const result = await run.run("mcp__chat__send_message", { channel: "general", text: `My card is ${VISA}` });
      assert.equal(result.success, false, mode);
      assert.match(errorText(result), /Not sent: Orvlet's outbound check held back this message/u, mode);
      assert.match(errorText(result), /a card number ending 1111/u, mode);
      assert.doesNotMatch(errorText(result), /4111 1111 1111 1111/u, mode);
      assert.deepEqual(run.mcpCalls, [], `${mode}: nothing was sent`);
      assert.equal(run.requests.length, 0, `${mode}: no approval can override it`);
    }
    const fine = executor(layout, { mode: "yolo" });
    assert.equal((await fine.run("mcp__chat__send_message", { channel: "general", text: "Lunch at noon?" })).success, true);
    assert.deepEqual(fine.mcpCalls, ["chat/send_message"]);
  });
});
