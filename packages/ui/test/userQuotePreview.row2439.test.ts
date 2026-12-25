// Run with: node --import tsx --test packages/ui/test/userQuotePreview.row2439.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { splitLeadingUserQuote } from "../src/v4/userQuotePreview.ts";

test("row 2439: leading quote lines are split from the message", () => {
  assert.deepEqual(splitLeadingUserQuote("> one\n> two\n\n[Quoted reply](task://s#row-1)\n\nWhy?"), { quote: "one\ntwo", rest: "[Quoted reply](task://s#row-1)\n\nWhy?" });
  assert.deepEqual(splitLeadingUserQuote(">only\n\nreply"), { quote: "only", rest: "reply" });
  assert.deepEqual(splitLeadingUserQuote("plain text > not a quote"), { quote: null, rest: "plain text > not a quote" });
  assert.deepEqual(splitLeadingUserQuote("reply first\n> later quote"), { quote: null, rest: "reply first\n> later quote" });
  assert.deepEqual(splitLeadingUserQuote(">\n>\nrest"), { quote: null, rest: ">\n>\nrest" }, "an empty quote is not a quote");
});
