import assert from "node:assert/strict";
import { waitFor } from "./wave20-editor-library-helpers.mjs";

/** The first real turn admits a draft pane to its durable task; later previews must stay there. */
export async function admittedTaskSession(pane, initialSessionId) {
  const sessionId = await pane.getAttribute("data-session-id");
  assert.ok(sessionId && sessionId !== "draft", "the first turn admitted a durable owning task");
  assert.ok(initialSessionId === "draft" || initialSessionId === sessionId,
    "the initialized owning task stayed in the same pane");
  return sessionId;
}

export async function assistantTextInLatestTurn(pane) {
  const latestTurn = pane.locator("section[data-turn-id]").last();
  const textRows = latestTurn.locator(
    '[class~="group/assistant-row"] [data-conversation-selectable="true"]',
  );
  return (await textRows.allInnerTexts()).at(-1) ?? "";
}

export async function readIdleState(page) {
  return {
    stopControls: await page.getByTestId("v4-stop").count(),
    permissionPanels: await page.getByTestId("permission-panel").count(),
    sendVisible: await page
      .getByTestId("v4-composer-send")
      .isVisible()
      .catch(() => false),
    composerEmpty: (await page.getByTestId("v4-composer-input").innerText()).trim() === "",
  };
}

export function isIdleState(state) {
  return (
    state.stopControls === 0 &&
    state.permissionPanels === 0 &&
    state.sendVisible &&
    state.composerEmpty
  );
}

export async function waitForIdle(page, label, timeoutMs = 240_000) {
  await waitFor(
    // An empty, idle composer has a disabled Send button. Its presence replaces Stop.
    async () => isIdleState(await readIdleState(page)),
    label,
    timeoutMs,
  );
}

export function isOffer(text) {
  return (
    /\b(?:report|feedback|issue)\b/iu.test(text) &&
    /\b(?:would you like|do you want|shall i|should i|if you(?:'d| would) like|if you want|i can (?:prepare|draft|write)|i could (?:prepare|draft))\b/iu.test(
      text,
    )
  );
}

export async function revealReadFailures(pane) {
  const turn = pane.locator("section[data-turn-id]").last();
  const result = { historyDisclosuresOpened: 0, exploreDisclosuresOpened: 0 };
  for (const [selector, counter] of [
    ['button[data-history-open="false"]', "historyDisclosuresOpened"],
    [
      '[data-tool-name="Explore"] [data-testid^="tool-summary-trigger-explore:"][aria-expanded="false"]',
      "exploreDisclosuresOpened",
    ],
  ]) {
    const closed = turn.locator(selector);
    while ((await closed.count()) > 0) {
      assert.ok(result[counter] < 8, "the three-read turn has a bounded number of disclosures");
      const testId = await closed.first().getAttribute("data-testid");
      assert.ok(testId, "the disclosure has a stable visible control");
      const trigger = turn.getByTestId(testId);
      await trigger.click();
      await waitFor(
        async () => (await trigger.getAttribute("aria-expanded")) === "true",
        "read history disclosure expanded",
        5_000,
      );
      result[counter]++;
    }
  }
  result.failedReadBlocks = await turn
    .locator('[data-tool-name="Read"][data-status="failed"]')
    .count();
  result.completedReadBlocks = await turn
    .locator('[data-tool-name="Read"][data-status="completed"]')
    .count();
  result.readBlocks = await turn.locator('[data-tool-name="Read"]').count();
  return result;
}
export function feedbackReminderPresent(messages) {
  return (
    Array.isArray(messages) &&
    messages.some((message) => {
      const content =
        typeof message?.content === "string"
          ? message.content
          : Array.isArray(message?.content)
            ? message.content
                .filter((part) => part?.type === "text")
                .map((part) => part.text)
                .join("\n")
            : "";
      return (
        content.includes("Several consecutive tool calls in this task failed.") &&
        content.includes("Wait for their agreement before calling app_draft_feedback_report.")
      );
    })
  );
}
export function safeRequestSummary(requests) {
  return requests.map((request) => ({
    phase: request.phase,
    model: request.model,
    streaming: request.streaming,
    authorizationPresent: request.authorizationPresent,
    offeredTools: request.offeredTools,
    returnedTools: request.returnedTools,
    status: request.status,
    completed: request.completed,
    responseTextPresent: request.responseTextPresent,
    feedbackReminderPresent: request.feedbackReminderPresent,
    finishReason: request.finishReason,
  }));
}
