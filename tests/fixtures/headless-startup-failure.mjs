// Deliberately failed test: its model listener must close and the process must exit.
import test from "node:test";
import { createTestHome, startServe, startTestModel } from "../support/headlessServer.ts";
test("deliberately failed CLI startup", async (t) => {
  const model = await startTestModel(t, []);
  console.log(`FIXTURE_MODEL_PORT=${model.port}`);
  const home = await createTestHome(model.port, "orvlet-failed-start-");
  t.after(() => home.cleanup());
  await startServe(["--invalid-fixture-option"], home.env, home.workspace);
});
