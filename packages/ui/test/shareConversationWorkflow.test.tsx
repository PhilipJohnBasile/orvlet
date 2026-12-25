// specs/publishing.md: `/share` opens the current task's Publish dialog; nothing is sent until Publish.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPublishingService } from "@orvlet/services";
import type { PublishDestination, PublishRecord, PublishRequest } from "@orvlet/shared/publishing";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { usePublishConversation } from "../src/publishing/usePublishConversation.js";
import { useCoreSlashCommands } from "../src/v4/useCoreSlashCommands.js";

// Construct a synthetic redaction fixture without storing a credential-shaped literal.
const SECRET = `ghp_${"a".repeat(36)}`;

function createPublishService() {
  const destination: PublishDestination = {
    id: "destination-1",
    kind: "gist",
    host: "github.com",
    name: "Secret gist",
    createdAt: 1,
  };
  const records: PublishRecord[] = [];
  const requests: PublishRequest[] = [];
  const service: IPublishingService = {
    async listDestinations() {
      return [destination];
    },
    async addDestination() {
      throw new Error("unused");
    },
    async removeDestination() {},
    async suggestFolders() {
      return [];
    },
    async listPublications({ subject } = {}) {
      return records.filter((record) => !subject || JSON.stringify(record.subject) === JSON.stringify(subject));
    },
    async publish(request) {
      requests.push(request);
      const record: PublishRecord = {
        id: "gist-123",
        destinationId: destination.id,
        destinationName: destination.name,
        kind: "gist",
        subject: request.subject,
        title: "Deploy [REDACTED]",
        link: "https://gist.github.com/owner/gist-123",
        target: { gistId: "gist-123", host: "github.com" },
        files: [],
        createdAt: 2,
      };
      records.push(record);
      return record;
    },
    async revoke({ id }) {
      const index = records.findIndex((record) => record.id === id);
      const record = { ...records[index]!, revokedAt: 3 };
      records[index] = record;
      return record;
    },
  };
  return { service, requests };
}

const flush = async () => {
  for (let index = 0; index < 5; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("/share opens this task's preview and publishes the confirmed redacted files", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { service, requests } = createPublishService();
  const root = createRoot(container);
  function Probe() {
    const commands = useCoreSlashCommands({
      cliSlashCommandNames: new Set(),
      workspacePath: "/workspace",
      sessionId: "task-1",
      openContext: () => {},
    });
    const publishDialog = usePublishConversation({
      sessionId: "task-1",
      store: {
        readAllRowsForExport: async () => [
          { kind: "userInput", rowId: 1, text: `Deploy with ${SECRET}` },
          { kind: "assistantText", rowId: 2, text: "Done.", state: "complete" },
        ] as never,
      },
      title: `Deploy ${SECRET}`,
      service,
      platform: {
        selectDirectory: async () => null,
        openExternal: () => {},
      },
    });
    return (
      <>
        <button data-testid="share-command" onClick={() => commands.handleCommandText("/share")}>
          Share
        </button>
        {publishDialog}
      </>
    );
  }

  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <Probe />
      </OrvletIntlProvider>,
    ),
  );
  await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=share-command]")!.click());
  await flush();

  const doc = testDom.window.document;
  assert.ok(doc.querySelector("[data-testid=publish-dialog]"), "/share opens Publish for the active task");
  assert.deepEqual(requests, [], "the preview does not publish by itself");
  assert.equal(doc.querySelector("[data-testid=publish-sent-title]")!.textContent, "Deploy [REDACTED] (published from Orvlet)");
  const markdown = doc.querySelector<HTMLElement>("[data-testid=publish-preview]")!.textContent ?? "";
  assert.match(markdown, /\[REDACTED\]/);
  assert.doesNotMatch(markdown, /ghp_/);

  const submit = doc.querySelector<HTMLButtonElement>("[data-testid=publish-submit]")!;
  assert.equal(submit.disabled, true, "secret-like values require explicit redaction acceptance");
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=publish-accept-redaction] button")!.click());
  await act(async () => submit.click());
  await flush();

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.destinationId, "destination-1");
  assert.deepEqual(requests[0]!.subject, { type: "conversation", taskId: "task-1" });
  assert.equal(requests[0]!.acceptRedaction, true);
  assert.deepEqual(requests[0]!.files.map((file) => file.path), ["conversation.md", "conversation.html"]);
  assert.match(doc.querySelector("[data-testid=publish-result]")!.textContent ?? "", /gist\.github\.com\/owner\/gist-123/);

  await act(async () => root.unmount());
});
