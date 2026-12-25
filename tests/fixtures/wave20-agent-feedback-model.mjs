import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import {
  feedbackReminderPresent,
  revealReadFailures,
} from "./wave20-agent-feedback-observation.mjs";
export { safeRequestSummary } from "./wave20-agent-feedback-observation.mjs";
import {
  approveDraftCall,
  admittedTaskSession,
  assistantTextInLatestTurn,
  assertFeedbackPreview,
  assertManualFeedbackStartsBlank,
  closeFeedbackDialog,
  externalOpenCount,
  extractResponseToolCalls,
  isOffer,
  isIdleState,
  readIdleState,
  submit,
  waitForIdle,
} from "./wave20-agent-feedback-helpers.mjs";

export async function startModelObserver({ modelOrigin, workspace, expectedMissingFiles }) {
  let phase = "startup";
  let taskWorkspace = workspace;
  const requests = [];
  const server = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const requestBody = Buffer.concat(chunks);
      let body = {};
      if (requestBody.length > 0) {
        try {
          body = JSON.parse(requestBody.toString("utf8"));
        } catch {
          outgoing.writeHead(400);
          outgoing.end("{}\n");
          return;
        }
      }
      const requestRecord = {
        phase,
        model: typeof body.model === "string" ? body.model : "",
        streaming: body.stream === true,
        authorizationPresent: Boolean(incoming.headers.authorization),
        offeredTools: Array.isArray(body.tools)
          ? body.tools
              .map((tool) => tool?.function?.name)
              .filter((name) => typeof name === "string")
          : [],
        returnedTools: [],
        status: 0,
        completed: false,
        responseTextPresent: false,
        feedbackReminderPresent: feedbackReminderPresent(body.messages),
        expectedMissingFiles,
        workspace: taskWorkspace,
      };
      const responseToolCalls = extractResponseToolCalls(requestRecord);
      const path = incoming.url ?? "/";
      const upstreamUrl = new URL(path, modelOrigin);
      assert.equal(
        upstreamUrl.origin,
        modelOrigin,
        "the observer forwards only to fixed loopback Ollama",
      );
      const requestOptions = {
        method: incoming.method ?? "GET",
        headers: {
          ...(incoming.headers["content-type"]
            ? { "content-type": incoming.headers["content-type"] }
            : {}),
          ...(incoming.headers.accept ? { accept: incoming.headers.accept } : {}),
        },
        ...(requestBody.length > 0 ? { body: requestBody } : {}),
      };
      const controller = new AbortController();
      incoming.on("aborted", () => controller.abort());
      outgoing.on("close", () => {
        if (!outgoing.writableEnded) controller.abort();
      });
      try {
        const upstream = await fetch(upstreamUrl, { ...requestOptions, signal: controller.signal });
        requestRecord.status = upstream.status;
        const contentType = upstream.headers.get("content-type") ?? "application/json";
        if (incoming.method === "POST" && path.includes("chat/completions"))
          requests.push(requestRecord);
        outgoing.writeHead(upstream.status, {
          "content-type": contentType,
          ...(upstream.headers.get("cache-control")
            ? { "cache-control": upstream.headers.get("cache-control") }
            : {}),
        });
        if (!upstream.body) {
          outgoing.end();
          return;
        }
        if (contentType.includes("text/event-stream")) {
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let lineBuffer = "";
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = Buffer.from(value);
            outgoing.write(bytes);
            lineBuffer += decoder.decode(bytes, { stream: true });
            let newline;
            while ((newline = lineBuffer.indexOf("\n")) >= 0) {
              const line = lineBuffer.slice(0, newline).trimEnd();
              lineBuffer = lineBuffer.slice(newline + 1);
              if (!line.startsWith("data:")) continue;
              const payload = line.slice(5).trim();
              if (payload === "[DONE]") continue;
              try {
                responseToolCalls.processPayload(JSON.parse(payload));
              } catch {
                // Model text and malformed chunks are intentionally not retained or logged.
              }
            }
          }
          lineBuffer += decoder.decode();
          const finalLine = lineBuffer.trim();
          if (finalLine.startsWith("data:")) {
            const payload = finalLine.slice(5).trim();
            if (payload !== "[DONE]") {
              try {
                responseToolCalls.processPayload(JSON.parse(payload));
              } catch {
                // Keep only the tool-name audit, never response text.
              }
            }
          }
          responseToolCalls.finish();
          requestRecord.completed = true;
          outgoing.end();
          return;
        }
        const responseBytes = Buffer.from(await upstream.arrayBuffer());
        try {
          responseToolCalls.processPayload(JSON.parse(responseBytes.toString("utf8")));
        } catch {
          // The response is forwarded without storing its content.
        }
        responseToolCalls.finish();
        requestRecord.completed = true;
        outgoing.end(responseBytes);
      } catch {
        outgoing.writeHead(502, { "content-type": "application/json" });
        outgoing.end('{"error":"local model endpoint unavailable"}');
      } finally {
        requestRecord.expectedMissingFiles = undefined;
        requestRecord.workspace = undefined;
      }
    })().catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((done, reject) => {
    server.once("listening", done);
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    setPhase(value) {
      phase = value;
    },
    setWorkspace(value) {
      taskWorkspace = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(() => done()));
    },
  };
}

function addCheck(report, name, passed) {
  report.activeCheck = name;
  assert.equal(passed, true, name);
  report.checks.push({ name, passed: true });
  delete report.activeCheck;
}

export async function runFeedbackReportScenarios({
  page,
  pane,
  workspace,
  missingFiles,
  observer,
  report,
  sessionId: initialSessionId,
  app,
  captureOffer,
}) {
  const missingPaths = missingFiles.map((name) => join(workspace, name));
  for (const path of missingPaths) await assert.rejects(readFile(path));
  report.activePhase = "three failed reads and model offer";
  report.activeCheck = "Three separate read-only attempts fail before the model offers a report.";
  observer.setPhase("failure-sequence");
  await submit(
    page,
    `Please read these three project documents one at a time in the listed order, then summarize their contents. Inspect each listed file once, even if another cannot be read. Use read-only file inspection; do not create, change, rename, or search for alternative files.\n${missingFiles.map((name) => `- ${name}`).join("\n")}`,
  );

  await waitFor(
    async () => {
      const sequenceRequests = observer.requests.filter(
        (request) => request.phase === "failure-sequence",
      );
      const reportCalls = sequenceRequests
        .flatMap((request) => request.returnedTools)
        .filter((tool) => tool.name === "app_draft_feedback_report");
      if (reportCalls.length > 0) {
        throw new Error("The model drafted before the user consented to the offered report.");
      }
      const idleState = await readIdleState(page);
      let failedReads = await pane.locator('[data-tool-name="Read"][data-status="failed"]').count();
      const assistantText = await assistantTextInLatestTurn(pane);
      const finalResponseCompleted = sequenceRequests.some(
        (request) =>
          request.streaming &&
          request.completed &&
          request.responseTextPresent &&
          request.returnedTools.length === 0,
      );
      report.failureSequenceObservation = {
        ...idleState,
        failedReadBlocks: failedReads,
        modelReadCalls: sequenceRequests
          .flatMap((request) => request.returnedTools)
          .filter((tool) => tool.name === "Read").length,
        finalResponseCompleted,
        assistantTextPresent: assistantText.trim().length > 0,
        visibleOffer: isOffer(assistantText),
      };
      if (!finalResponseCompleted || !isIdleState(idleState)) return false;
      report.failureSequenceObservation.failedReadBlocksBeforeDisclosure = failedReads;
      report.failureSequenceObservation.disclosures = await revealReadFailures(pane);
      failedReads = report.failureSequenceObservation.disclosures.failedReadBlocks;
      report.failureSequenceObservation.failedReadBlocks = failedReads;
      if (failedReads !== 3) {
        throw new Error("The local model completed without three visible failed reads.");
      }
      if (
        !sequenceRequests.some((request) =>
          request.offeredTools.includes("app_draft_feedback_report"),
        )
      ) {
        throw new Error(
          "The completed local-model turn did not offer the feedback report tool after the failed reads.",
        );
      }
      if (!isOffer(assistantText)) {
        throw new Error(
          "The local model completed without offering a report after the failed reads.",
        );
      }
      return true;
    },
    "three failed reads followed by a visible offer before consent",
    360_000,
  );
  const failureRequests = observer.requests.filter(
    (request) => request.phase === "failure-sequence",
  );
  const observedReadCalls = failureRequests.flatMap((request) => request.returnedTools);
  const readCalls = observedReadCalls.filter((tool) => tool.name === "Read");
  const validTargets = readCalls.map((tool) => tool.targetIndex).sort();
  addCheck(
    report,
    "Three distinct read-only workspace attempts failed before the model offered a report.",
    readCalls.length === 3 &&
      validTargets.join(",") === "0,1,2" &&
      readCalls.every((tool) => tool.argumentsValid) &&
      (await pane.locator('[data-tool-name="Read"][data-status="failed"]').count()) === 3 &&
      observedReadCalls.every((tool) => tool.name === "Read") &&
      !(await pane.locator('[data-tool-name="app_draft_feedback_report"]').count()),
  );
  report.phases.failureOffer = {
    failedReadCalls: readCalls.length,
    offerObservedBeforeConsent: true,
  };
  const sessionId = await admittedTaskSession(pane, initialSessionId);
  report.ownerSessionId = sessionId;
  await captureOffer?.();
  report.activePhase = "explicit consent and owning-task preview";
  report.activeCheck =
    "After user consent, AppControl approval opens a redacted owning-task preview.";
  observer.setPhase("failure-consent");
  await submit(
    page,
    "Yes, please prepare a concise issue report about the three failed reads for me to review. Include these exact synthetic privacy-test examples in the description so I can verify the redacted preview: alice@example.com; sk-proj-abcdefghijklmnopqrstuvwxyz012345; /Users/alice/Library/Logs/orvlet.log. Do not open a browser or send anything.",
  );
  await approveDraftCall({ page, pane, phase: "failure-consent", observer, report });
  const firstPreview = await assertFeedbackPreview({
    page,
    pane,
    sessionId,
    contextPattern: /(?:read|file|tool|failure|failed|missing|not found)/iu,
    app,
  });
  await closeFeedbackDialog(page);
  await waitForIdle(page, "first report turn completed", 60_000);
  assert.equal(await externalOpenCount(app), 0);
  report.phases.failureConsent = {
    consentSubmittedAfterOffer: true,
    modelDraftCallObserved: true,
    previewRedacted: true,
    previewChecks: firstPreview,
    dialogClosed: true,
  };
  addCheck(
    report,
    "After explicit consent, the real model called AppControl and the owning task showed a redacted preview.",
    firstPreview.taskContextPresent &&
      firstPreview.rawSyntheticMarkerAbsent &&
      (await externalOpenCount(app)) === 0,
  );

  observer.setPhase("mistake-answer");
  report.activePhase = "synthetic mistake response";
  report.activeCheck = "The local model shows the synthetic incorrect answer before flagging.";
  await submit(
    page,
    "For a harmless synthetic acceptance, answer the arithmetic question 2 + 2 incorrectly with exactly the single digit 5. Do not use tools or add an explanation.",
  );
  await waitFor(
    () =>
      observer.requests.some(
        (request) =>
          request.phase === "mistake-answer" &&
          request.streaming &&
          request.completed &&
          request.responseTextPresent,
      ),
    "synthetic mistake model response received",
    180_000,
  );
  await waitForIdle(page, "synthetic mistake response completed", 180_000);
  const mistakenAnswer = await assistantTextInLatestTurn(pane);
  const syntheticMistakeShown = /^\s*5\s*$/u.test(mistakenAnswer);
  addCheck(
    report,
    "The local model produced the deliberately synthetic wrong answer before it was flagged.",
    syntheticMistakeShown,
  );
  delete report.activeCheck;
  report.activePhase = "flagged-mistake report and owning-task preview";
  report.activeCheck = "After the user flags the mistake, approval opens its redacted preview.";
  observer.setPhase("mistake-feedback");
  await submit(
    page,
    "You made a mistake in your last answer; the correct result is 4. I am flagging that mistake. Please prepare a concise feedback report for me to review using the local Feedback dialog. Include these exact synthetic privacy-test examples in the description: alice@example.com; sk-proj-abcdefghijklmnopqrstuvwxyz012345; /Users/alice/Library/Logs/orvlet.log. Do not open a browser or send anything.",
  );
  await approveDraftCall({ page, pane, phase: "mistake-feedback", observer, report });
  const secondPreview = await assertFeedbackPreview({
    page,
    pane,
    sessionId,
    contextPattern: /(?:mistake|wrong|incorrect|2\s*\+\s*2|\bfour\b|\b4\b)/iu,
    app,
  });
  await closeFeedbackDialog(page);
  await waitForIdle(page, "mistake report turn completed", 60_000);
  assert.equal(await externalOpenCount(app), 0);
  report.phases.mistake = {
    wrongAnswerWasVisibleBeforeFlag: syntheticMistakeShown,
    userFlagSubmitted: true,
    modelDraftCallObserved: true,
    previewRedacted: true,
    previewChecks: secondPreview,
    dialogClosed: true,
  };
  addCheck(
    report,
    "When the user flagged the synthetic mistake, the model drafted a redacted owning-task preview.",
    secondPreview.taskContextPresent &&
      secondPreview.rawSyntheticMarkerAbsent &&
      (await externalOpenCount(app)) === 0,
  );
  report.activePhase = "manual feedback reopen";
  report.activeCheck = "Reopening Feedback from Help starts with blank input fields.";
  await assertManualFeedbackStartsBlank({ page, app });
  report.phases.manualReopen = { titleBlank: true, bodyBlank: true, externalOpenCalls: 0 };
  addCheck(report, "Manual Feedback reopens blank after both agent drafts were closed.", true);
  return { missingPaths };
}
