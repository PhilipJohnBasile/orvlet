// specs/publishing.md "Preview, secret scan and confirmation". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/publishDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { PublishDestination, PublishRecord, PublishRequest } from "@orvlet/shared/publishing";
import type { IPublishingService } from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PublishDialog } from "../src/publishing/PublishDialog.js";
import { buildConversationPublishFiles } from "../src/publishing/usePublishConversation.js";
import { requestPublishConversation } from "../src/publishing/publishRequests.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

function fakeService() {
  const calls: string[] = [];
  const published: PublishRequest[] = [];
  const destinations: PublishDestination[] = [{ id: "d1", kind: "gist", host: "github.com", name: "Secret gist", createdAt: 1 }];
  const records: PublishRecord[] = [];
  const service: IPublishingService = {
    async listDestinations() {
      calls.push("listDestinations");
      return destinations;
    },
    async addDestination() {
      throw new Error("unused");
    },
    async removeDestination() {},
    async suggestFolders() {
      return [];
    },
    async listPublications() {
      calls.push("listPublications");
      return records;
    },
    async publish(request) {
      calls.push("publish");
      published.push(request);
      const record: PublishRecord = {
        id: "r1",
        destinationId: "d1",
        destinationName: "Secret gist",
        kind: "gist",
        subject: request.subject,
        title: request.title,
        link: "https://gist.github.com/me/r1",
        target: { gistId: "r1", host: "github.com" },
        files: [],
        createdAt: 5,
      };
      records.push(record);
      return record;
    },
    async revoke({ id }) {
      calls.push(`revoke:${id}`);
      const record = { ...records[0]!, revokedAt: 9 };
      records[0] = record;
      return record;
    },
  };
  return { service, calls, published };
}

const flush = async () => {
  for (let index = 0; index < 5; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("nothing is sent before Publish; secret-like values must be accepted as redacted; revoke asks first", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { service, calls, published } = fakeService();
  const opened: string[] = [];
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PublishDialog
          open
          onOpenChange={() => {}}
          title="Fix the parser"
          subject={{ type: "conversation", taskId: "task-1" }}
          loadFiles={async () => [{ path: "conversation.md", dataBase64: b64(`token ${SECRET}\n`) }]}
          service={service}
          platform={{ selectDirectory: async () => null, openExternal: (url: string) => opened.push(url) }}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const doc = testDom.window.document;
  assert.deepEqual(calls.filter((call) => call === "publish"), [], "opening sends nothing");
  const preview = doc.querySelector("[data-testid=publish-preview]")!;
  assert.equal(preview.textContent, "token [REDACTED]\n");
  const submit = doc.querySelector<HTMLButtonElement>("[data-testid=publish-submit]")!;
  assert.equal(submit.disabled, true, "Publish waits for the redaction choice");
  const checkbox = doc.querySelector<HTMLButtonElement>("[data-testid=publish-accept-redaction] button")!;
  await act(async () => checkbox.click());
  assert.equal(submit.disabled, false);
  await act(async () => submit.click());
  await flush();
  assert.equal(published.length, 1);
  assert.equal(published[0]!.acceptRedaction, true);
  assert.equal(published[0]!.destinationId, "d1");
  assert.match(doc.querySelector("[data-testid=publish-result]")!.textContent ?? "", /gist\.github\.com\/me\/r1/);

  const revoke = doc.querySelector<HTMLButtonElement>("[data-testid=publish-revoke]")!;
  await act(async () => {
    revoke.click();
  });
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.title, "Revoke this publication?");
  assert.equal(calls.includes("revoke:r1"), false, "nothing is deleted before confirming");
  await act(async () => {
    useConfirmDialogStore.getState().settleConfirmation(true);
  });
  await flush();
  assert.equal(calls.includes("revoke:r1"), true);
  await act(async () => root.unmount());
});

test("the conversation payload is the redacted Markdown and HTML export", async () => {
  const rows = [
    { kind: "userInput", rowId: 1, text: `use ${SECRET}` },
    { kind: "assistantText", rowId: 2, text: "Done.", state: "complete" },
  ];
  const files = await buildConversationPublishFiles(
    { readAllRowsForExport: async () => rows as never },
    "Fix",
    new Date("2026-09-29T00:00:00Z"),
  );
  assert.deepEqual(files.map((file) => file.path), ["conversation.md", "conversation.html"]);
  const markdown = Buffer.from(files[0]!.dataBase64, "base64").toString("utf8");
  assert.doesNotMatch(markdown, /ghp_/);
  const html = Buffer.from(files[1]!.dataBase64, "base64").toString("utf8");
  assert.match(html, /Content-Security-Policy/);
  await assert.rejects(buildConversationPublishFiles({ readAllRowsForExport: async () => null as never }, "x"), /not ready/);
  // Requests reach only a pane that listens for that task.
  assert.equal(requestPublishConversation("nobody"), false);
});

// Review finding F2: the preview shows every file, states cuts, and the title as sent.
test("the preview lists every file with its full text on request and the title as it is sent", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { service } = fakeService();
  const root = createRoot(container);
  const long = `${"A".repeat(25_000)} tail ${SECRET}`;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PublishDialog
          open
          onOpenChange={() => {}}
          title={`Deploy with ${SECRET}`}
          subject={{ type: "conversation", taskId: "task-2" }}
          loadFiles={async () => [
            { path: "conversation.md", dataBase64: b64(long) },
            { path: "conversation.html", dataBase64: b64("<p>html body</p>") },
          ]}
          service={service}
          platform={{ selectDirectory: async () => null, openExternal: () => {} }}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const doc = testDom.window.document;
  assert.equal(doc.querySelector("[data-testid=publish-sent-title]")!.textContent, "Deploy with [REDACTED] (published from Orvlet)");
  assert.equal(doc.querySelectorAll("[data-testid=publish-file]").length, 2);
  assert.match(doc.querySelector("[data-testid=publish-files]")!.textContent ?? "", /conversation\.html/);
  const previews = [...doc.querySelectorAll("[data-testid=publish-preview]")];
  assert.equal(previews[1]!.textContent, "<p>html body</p>");
  assert.equal(previews[0]!.textContent!.length, 20_000);
  const showAll = doc.querySelector<HTMLButtonElement>("[data-testid=publish-show-all]")!;
  assert.match(showAll.textContent ?? "", /more characters are sent/);
  await act(async () => showAll.click());
  const expanded = doc.querySelectorAll("[data-testid=publish-preview]")[0]!.textContent!;
  assert.match(expanded, /tail \[REDACTED\]$/);
  assert.match(doc.querySelector("[data-testid=publish-accept-redaction]")!.textContent ?? "", /the title, conversation\.md/);
  await act(async () => root.unmount());
});

test("removing a destination asks first", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { service } = fakeService();
  const removed: string[] = [];
  service.removeDestination = async ({ id }) => {
    removed.push(id);
  };
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PublishDialog
          open
          onOpenChange={() => {}}
          title="t"
          subject={{ type: "conversation", taskId: "task-3" }}
          loadFiles={async () => [{ path: "conversation.md", dataBase64: b64("x") }]}
          service={service}
          platform={{ selectDirectory: async () => null, openExternal: () => {} }}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const doc = testDom.window.document;
  await act(async () => doc.querySelector<HTMLButtonElement>("[aria-label='Remove this destination']")!.click());
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.title, "Remove this destination?");
  assert.deepEqual(removed, []);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
  await flush();
  assert.deepEqual(removed, [], "cancel removes nothing");
  await act(async () => root.unmount());
});
