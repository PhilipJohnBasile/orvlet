// The agent's review guide tool on the Host (row 3047): per pull request outcomes, and refusal without a port.
import assert from "node:assert/strict";
import test from "node:test";
import { handleStartReviewGuides } from "../src/session/appControlReviewGuides.js";

const workspace = { workspacePath: "/repo" };

test("reports each pull request's outcome in order and passes the numbers and instructions through", async () => {
  const seen: unknown[] = [];
  const result = await handleStartReviewGuides(
    async (scope, input) => {
      seen.push({ scope, input });
      return [
        { number: 3, status: "written", message: "Wrote a guide with 2 stops." },
        { number: 9, status: "failed", message: "no such pull request" },
        { number: 4, status: "kept", message: "A current guide already exists." },
      ];
    },
    workspace,
    { pullRequests: [3, 9, 4], instructions: "Focus on API compatibility." },
    "widgets",
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.message, /#3: written\.[\s\S]*#9: failed\. no such pull request[\s\S]*#4: kept\./u);
  assert.deepEqual(seen, [{ scope: workspace, input: { numbers: [3, 9, 4], instructions: "Focus on API compatibility." } }]);
});

test("refuses without a Git service and reports a thrown failure", async () => {
  const none = await handleStartReviewGuides(undefined, workspace, { pullRequests: [1] }, "widgets");
  assert.equal(none.ok, false);
  const failed = await handleStartReviewGuides(
    async () => {
      throw new Error("the model is offline");
    },
    workspace,
    { pullRequests: [1] },
    "widgets",
  );
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.match(failed.message, /the model is offline/u);
});
