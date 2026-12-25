// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/selectionSideSlashCommand.test.ts
// The composer's /side and /btw commands (side chat): what the parser accepts, when the command is
// offered, and the one-creation-at-a-time guard of the side chat runtime. The side chat itself (a
// fork that sees the parent and never writes to it) is exercised through the protocol agent in
// apps/orvlet-cli/packages/bootstrap/test/v4-conversation-branches.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSelectionSideSlashCommand } from "../src/v4/slashCommands.ts";
import { shouldOfferSideSlashCommand } from "../src/slashCommandHelpers.ts";
import {
  buildSelectionSideChatKey,
  createSelectionSideChat,
  getSelectionSideChatOpenState,
  registerSelectionSideChatOpener,
  requestSelectionSideChatOpen,
} from "../src/lib/selectionSideChatRuntime.ts";

test("/side and /btw with a question start a side chat; anything else is a normal message", () => {
  assert.deepEqual(parseSelectionSideSlashCommand("/btw what does this regex match?"), {
    command: "btw",
    text: "what does this regex match?",
    displayText: "/btw what does this regex match?",
  });
  assert.deepEqual(parseSelectionSideSlashCommand("  /SIDE  explain\nthe diff  "), {
    command: "side",
    text: "explain\nthe diff",
    displayText: "/SIDE  explain\nthe diff",
  });
  // No question, a different command, or text before the command: not a side chat.
  assert.equal(parseSelectionSideSlashCommand("/btw"), null);
  assert.equal(parseSelectionSideSlashCommand("/btw    "), null);
  assert.equal(parseSelectionSideSlashCommand("/btwx question"), null);
  assert.equal(parseSelectionSideSlashCommand("please /btw question"), null);
  // Attachments (files or context chips) keep the message in the main conversation.
  assert.equal(parseSelectionSideSlashCommand("/btw question", [{ id: "file" }]), null);
  assert.equal(parseSelectionSideSlashCommand("/btw question", [], { contextAttachmentCount: 1 }), null);
  // When the catalog names the enabled commands, only those are recognized.
  assert.equal(parseSelectionSideSlashCommand("/btw question", [], { enabledCommandNames: ["/side"] }), null);
  assert.equal(
    parseSelectionSideSlashCommand("/side question", [], { enabledCommandNames: ["/side"] })?.command,
    "side",
  );
});

test("the command is offered only in a started, writable, non-side conversation on a wide window", () => {
  const base = { isDraft: false, selectionSideChat: false, readOnly: false, isMobileViewport: false };
  assert.equal(shouldOfferSideSlashCommand(base), true);
  assert.equal(shouldOfferSideSlashCommand({ ...base, isDraft: true }), false);
  assert.equal(shouldOfferSideSlashCommand({ ...base, selectionSideChat: true }), false);
  assert.equal(shouldOfferSideSlashCommand({ ...base, readOnly: true }), false);
  assert.equal(shouldOfferSideSlashCommand({ ...base, isMobileViewport: true }), false);
});

test("one creation per parent at a time, and the focused pane's opener handles the request", async () => {
  const key = buildSelectionSideChatKey("/workspace", "sess_parent");
  let release!: (id: string) => void;
  let creations = 0;
  const create = () => {
    creations += 1;
    return new Promise<string>((resolve) => (release = resolve));
  };
  const first = createSelectionSideChat(key, create);
  const second = createSelectionSideChat(key, create);
  assert.equal(creations, 1, "a second request while the first is pending reuses it");
  release("sess_side_1");
  assert.equal(await first, "sess_side_1");
  assert.equal(await second, "sess_side_1");
  // Released after completion: the next request creates a new side chat.
  const third = createSelectionSideChat(key, async () => "sess_side_2");
  assert.equal(await third, "sess_side_2");

  assert.equal(getSelectionSideChatOpenState(key), "unavailable");
  const opened: string[] = [];
  const unregisterBackground = registerSelectionSideChatOpener(key, async () => void opened.push("background"), false);
  const unregisterFocused = registerSelectionSideChatOpener(key, async () => void opened.push("focused"), true);
  assert.equal(getSelectionSideChatOpenState(key), "ready");
  assert.equal(requestSelectionSideChatOpen(key), true);
  assert.deepEqual(opened, ["focused"]);
  unregisterFocused();
  unregisterBackground();
  assert.equal(requestSelectionSideChatOpen(key), false);
});
