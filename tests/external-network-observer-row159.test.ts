// Parity row 159: the nettop parser of the real-app network observer
// (tests/fixtures/external-network-observer.row159.mjs). The sample is nettop's real CSV shape as
// written by script(1): terminal control bytes before the first header, CR line ends, a header per
// sample, process summary rows followed by their open flows with epid/euuid.
import assert from "node:assert/strict";
import test from "node:test";
import { parseNettopExternal } from "./fixtures/external-network-observer.row159.mjs";

const header = "time,,interface,state,bytes_in,bytes_out,rx_dupe,rx_ooo,re-tx,rtt_avg,rcvsize,tx_win,tc_class,tc_mgt,cc_algo,P,C,R,W,arch,epid,euuid,";
const sample = [
  `\u0004\b\b${header}`,
  "04:13:47.780826,node.12043,,,0,30,0,0,0,,,,,,,,,,,,,,",
  "04:13:47.779490,udp4 *:58209<->*:*,en0,,0,30,,,,,786896,,BE,,,,,,,so,0,4C4C4410-5555-3144-A1FF-5D6D733A67F3,",
  "04:13:47.780831,node.12045,,,0,0,0,0,0,,,,,,,,,,,,,,",
  header,
  "04:01:41.666207,mDNSResponder.711,,,100,50,0,0,0,,,,,,,,,,,,,,",
  "04:01:41.665798,udp4 192.168.1.50:50000<->1.1.1.1:53,en0,,60,40,,,,,0,,BE,,,,,,,so,598,687EC394-40AF-311F-BA72-B78D723C8741,",
  "04:01:41.665799,udp4 *:5353<->*:*,en0,,60,40,,,,,0,,CTL,,,,,,,so,711,979C0A62-49FE-4739-BDCB-CAC584AC832D,",
].map((line) => `${line}\r`).join("\n");

test("nettop CSV: processes, flows with owner and effective PID, and the epid columns are found", () => {
  const parsed = parseNettopExternal(sample);
  assert.equal(parsed.hasEpidColumns, true, "the header after script(1)'s control bytes is recognised");
  assert.deepEqual([...parsed.processes.keys()], [12043, 12045, 711]);
  assert.equal(parsed.processes.get(12045)?.name, "node", "a process whose flow already closed keeps its summary row");
  assert.deepEqual(
    parsed.flows.map((flow) => [flow.owner, flow.epid]),
    [[12043, null], [711, 598], [711, 711]],
    "epid 0 is 'not reported'; a daemon's flow on behalf of PID 598 is attributed to it",
  );
  assert.equal(parsed.flows[1]?.flow, "udp4 192.168.1.50:50000<->1.1.1.1:53");
});

test("nettop CSV without the epid columns is reported, not silently accepted", () => {
  const parsed = parseNettopExternal("time,,interface,state,bytes_in\nx,node.1,,,0\n");
  assert.equal(parsed.hasEpidColumns, false);
  assert.deepEqual(parsed.flows, []);
});
