import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEV_PROTOCOL_HANDLER_OPT_IN_ENV,
  decideProtocolClientRegistration,
} from "../packages/desktop/src/main/desktopProtocolClientRegistration.js";

const notDefault = () => false;
const alreadyDefault = () => true;

test("protocol handler: packaged builds register unless already the default", () => {
  assert.deepEqual(
    decideProtocolClientRegistration({ isPackaged: true, env: {}, isAlreadyDefault: notDefault }),
    { register: true, reason: "packaged" },
  );
  assert.deepEqual(
    decideProtocolClientRegistration({ isPackaged: true, env: {}, isAlreadyDefault: alreadyDefault }),
    { register: false, reason: "already-default" },
  );
});

test("protocol handler: development launches never register without the explicit opt-in", () => {
  let queried = false;
  for (const value of [undefined, "", "0", "true", "yes"]) {
    const decision = decideProtocolClientRegistration({
      isPackaged: false,
      env: { [DEV_PROTOCOL_HANDLER_OPT_IN_ENV]: value },
      isAlreadyDefault: () => {
        queried = true;
        return false;
      },
    });
    assert.deepEqual(decision, { register: false, reason: "development" }, String(value));
  }
  assert.equal(queried, false, "a development launch does not even query the OS handler");
});

test("protocol handler: ORVLET_REGISTER_PROTOCOL_HANDLER=1 registers a development launch once", () => {
  const env = { [DEV_PROTOCOL_HANDLER_OPT_IN_ENV]: " 1 " };
  assert.equal(DEV_PROTOCOL_HANDLER_OPT_IN_ENV, "ORVLET_REGISTER_PROTOCOL_HANDLER");
  assert.deepEqual(
    decideProtocolClientRegistration({ isPackaged: false, env, isAlreadyDefault: notDefault }),
    { register: true, reason: "development-opt-in" },
  );
  assert.deepEqual(
    decideProtocolClientRegistration({ isPackaged: false, env, isAlreadyDefault: alreadyDefault }),
    { register: false, reason: "already-default" },
  );
});
