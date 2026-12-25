import assert from "node:assert/strict";
import test from "node:test";
import { startCoedit } from "../src/collab/coedit/startCoedit.js";
import { useCollabCoeditStore } from "../src/collab/coedit/collabCoeditStore.js";

for (const stage of ["check", "open", "recheck"] as const) {
  test(`cancel during ${stage} cannot publish a co-edit session`, async () => {
    const controller = new AbortController();
    let checks = 0;
    let opens = 0;
    let sends = 0;
    const closes: string[] = [];
    const result = await startCoedit({
      path: "/workspace/file.ts",
      name: "file.ts",
      sessionId: "s1",
      docId: "d1",
      signal: controller.signal,
      check: async () => {
        checks += 1;
        if ((stage === "check" && checks === 1) || (stage === "recheck" && checks === 2))
          controller.abort();
        return null;
      },
      snapshot: () => ({ text: "source", version: "1" }),
      guestName: () => "Guest",
      bridge: {
        openCollabDoc: async () => {
          opens += 1;
          if (stage === "open") controller.abort();
          return true;
        },
        closeCollabDoc: (request) => closes.push(request.docId),
        sendCollabDocMessages: () => {
          sends += 1;
        },
      },
      onCreated: (session) => useCollabCoeditStore.getState().setStarting(session),
      onEnded: (session, reason) => useCollabCoeditStore.getState().ended(session, reason),
    });
    assert.ok("message" in result);
    assert.equal(useCollabCoeditStore.getState().starting, null);
    assert.equal(opens, stage === "check" ? 0 : 1);
    assert.equal(closes.length, stage === "check" ? 0 : 1);
    if (stage !== "recheck") assert.equal(sends, 0);
  });
}

test("a superseded initial check never opens or clears the new starting session", async () => {
  let current = true;
  let opens = 0;
  const result = await startCoedit({
    path: "/workspace/file.ts",
    name: "file.ts",
    sessionId: "s1",
    docId: "d1",
    isCurrent: () => current,
    check: async () => {
      current = false;
      return null;
    },
    snapshot: () => ({ text: "source", version: "1" }),
    guestName: () => "Guest",
    onEnded() {},
    bridge: {
      openCollabDoc: async () => {
        opens += 1;
        return true;
      },
      closeCollabDoc() {},
      sendCollabDocMessages() {},
    },
  });
  assert.ok("message" in result);
  assert.equal(opens, 0);
});
