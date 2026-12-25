import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  isLocalNetworkIPv4,
  parseChatEvent,
  parseLanBaseUrl,
  parseModelIds,
  promptHidden,
} from "../scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs";

test("peer acceptance accepts the LAN and Tailscale IPv4 ranges only", () => {
  for (const address of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.9", "169.254.1.5", "100.64.0.1", "100.127.255.254"]) {
    assert.equal(isLocalNetworkIPv4(address), true, address);
  }
  for (const address of ["8.8.8.8", "172.15.255.255", "172.32.0.1", "192.169.0.1", "100.63.255.255", "100.128.0.1", "127.0.0.1", "0.0.0.0", "::1", "192.168.1"]) {
    assert.equal(isLocalNetworkIPv4(address), false, address);
  }
});

test("peer base URL keeps the endpoint on the Orvlet Engine v1 API", () => {
  const base = parseLanBaseUrl("https://192.168.1.20:47832/v1/");
  assert.equal(base.href, "https://192.168.1.20:47832/v1/");
  assert.equal(parseLanBaseUrl("http://studio.local:47832/v1").href, "http://studio.local:47832/v1/");
  for (const value of [
    "ftp://192.168.1.20:47832/v1",
    "http://user:pass@192.168.1.20:47832/v1",
    "http://192.168.1.20:47832/v1?key=secret",
    "http://192.168.1.20:47832/v1#fragment",
    "http://192.168.1.20:47832/",
    "http://192.168.1.20:47832/v1/models",
  ]) {
    assert.throws(() => parseLanBaseUrl(value), undefined, value);
  }
});

test("peer acceptance offers only unique nonempty model IDs", () => {
  assert.deepEqual(parseModelIds({ data: [{ id: "loaded-model" }, { id: "encoder" }, { id: "loaded-model" }, {}, { id: "  " }] }), ["loaded-model", "encoder"]);
  assert.throws(() => parseModelIds({ data: [] }), /no available model IDs/u);
  assert.throws(() => parseModelIds({ models: [] }), /model list/u);
});

test("peer acceptance parses streamed text and completion events", () => {
  assert.deepEqual(parseChatEvent('{"choices":[{"delta":{"content":"hello"}}]}'), { done: false, content: "hello" });
  assert.deepEqual(parseChatEvent("[DONE]"), { done: true, content: "" });
  assert.deepEqual(parseChatEvent('{"choices":[{"delta":{"role":"assistant"}}]}'), { done: false, content: "" });
  assert.throws(() => parseChatEvent("not json"), /invalid streamed response/u);
});

function fakeTerminal() {
  const input = new PassThrough();
  const modes = [];
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode) => {
    modes.push(mode);
    input.isRaw = mode;
    return input;
  };
  let written = "";
  const output = { write: (text) => (written += text) };
  return { input, output, modes, written: () => written };
}

test("the hidden key prompt never echoes and leaves the terminal paused so the helper can exit", async () => {
  const terminal = fakeTerminal();
  const answer = promptHidden("LAN key (input hidden): ", terminal.input, terminal.output);
  terminal.input.write("orvlet-lan-abc\x7fd\r");
  assert.equal(await answer, "orvlet-lan-abd");
  assert.equal(terminal.written(), "LAN key (input hidden): \n", "only the label and a newline are written");
  assert.deepEqual(terminal.modes, [true, false], "raw mode on for the key, then restored");
  assert.equal(terminal.input.isPaused(), true, "a flowing stdin would keep the helper running after it reports");
  assert.equal(terminal.input.listenerCount("data"), 0);
});

test("the hidden key prompt refuses a non-interactive input and pauses after Ctrl-C", async () => {
  await assert.rejects(promptHidden("Key: ", new PassThrough(), { write: () => true }), /interactive terminal/u);
  const terminal = fakeTerminal();
  const answer = promptHidden("Key: ", terminal.input, terminal.output);
  terminal.input.write("\x03");
  await assert.rejects(answer, /Cancelled/u);
  assert.equal(terminal.input.isPaused(), true);
});
