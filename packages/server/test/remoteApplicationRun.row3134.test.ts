import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteServerCommand, pickRemoteRuntimeEnv } from "../src/remote/connect.js";

const RUN_ID = "9d5e7478-d7d9-4ec1-8d27-65f35149506c";

test("remote launches forward the validated application run marker without widening the environment allowlist", () => {
  assert.deepEqual(pickRemoteRuntimeEnv({ ORVLET_APPLICATION_RUN_ID: RUN_ID.toUpperCase(), PRIVATE_TOKEN: "private" }), {
    ORVLET_APPLICATION_RUN_ID: RUN_ID,
  });
  assert.match(buildRemoteServerCommand({ remoteRuntimeEnv: { ORVLET_APPLICATION_RUN_ID: RUN_ID } }, undefined),
    /ORVLET_APPLICATION_RUN_ID='9d5e7478-d7d9-4ec1-8d27-65f35149506c'/u);
  for (const invalid of ["", "unknown", `${RUN_ID}; echo injected`, ` ${RUN_ID} `]) {
    assert.deepEqual(pickRemoteRuntimeEnv({ ORVLET_APPLICATION_RUN_ID: invalid }), {});
    assert.doesNotMatch(buildRemoteServerCommand({ remoteRuntimeEnv: { ORVLET_APPLICATION_RUN_ID: invalid } }, undefined), /ORVLET_APPLICATION_RUN_ID=/u);
  }
});
