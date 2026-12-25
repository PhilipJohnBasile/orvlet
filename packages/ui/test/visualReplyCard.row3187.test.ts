import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetVisualReplyPagesForTask,
  isPublishHtmlPageToolCall,
  parseVisualReplyPage,
  recallVisualReplyPage,
  rememberVisualReplyPage,
  withVisualReplyLinkBridge,
} from "../src/lib/visualReplies.ts";

const output = {
  status: "published",
  title: "  Quarterly chart  ",
  html: "<!doctype html><h1>chart</h1>",
  bytes: 34,
  embeddedImages: 1,
  skippedImages: [
    { src: "https://example.com/x.png", reason: "network images are not available to a page" },
    { bad: true },
  ],
};

test("row 3187: a published page is read from the stored JSON tool output", () => {
  assert.equal(isPublishHtmlPageToolCall({ toolName: "publish_html_page" }), true);
  assert.equal(isPublishHtmlPageToolCall({ toolName: "Read" }), false);
  const page = parseVisualReplyPage(JSON.stringify(output));
  assert.ok(page);
  assert.equal(page.title, "Quarterly chart");
  assert.equal(page.embeddedImages, 1);
  assert.deepEqual(page.skippedImages, [{ src: "https://example.com/x.png", reason: "network images are not available to a page" }]);
  // A completed card without a published result renders nothing, not an empty page.
  assert.equal(parseVisualReplyPage({ status: "failed" }), null);
  assert.equal(parseVisualReplyPage("not json"), null);
});

test("row 3187: the served copy gains a link shim that asks the host instead of navigating", () => {
  const served = withVisualReplyLinkBridge("<!doctype html><html><body><a href=\"https://example.com/x\">x</a></body></html>");
  assert.ok(served.includes("ui/open-link"), "the shim asks the host to open the link");
  assert.ok(served.indexOf("ui/open-link") < served.indexOf("</body>"), "the shim runs inside the page body");
  assert.match(served, /preventDefault/u);
  assert.match(served, /https\?/u, "only web links are handed to the host");
  // No closing body: the shim is appended; serving twice never stacks two shims.
  assert.ok(withVisualReplyLinkBridge("<p>hi</p>").endsWith("</script>"));
  assert.equal(withVisualReplyLinkBridge(served), served);
  // The stored page is untouched: parsing still returns the author's HTML.
  assert.equal(parseVisualReplyPage(output)?.html, output.html);
});

test("row 3187: the page is handed from the card to its side-pane tab and replaced, never shared", () => {
  const page = parseVisualReplyPage(output);
  assert.ok(page);
  rememberVisualReplyPage("task-1", "call-1", page);
  assert.deepEqual(recallVisualReplyPage("task-1", "call-1"), page);
  assert.equal(recallVisualReplyPage("task-1", "call-2"), null);
  assert.equal(recallVisualReplyPage("task-2", "call-1"), null);
  assert.equal(forgetVisualReplyPagesForTask("task-1"), 1);
  assert.equal(recallVisualReplyPage("task-1", "call-1"), null);
});
