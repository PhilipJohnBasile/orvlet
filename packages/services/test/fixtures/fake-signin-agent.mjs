// Fake ACP agent for the sign-in tests (row 3097). FAKE_MODE: ok | fail | slow | device. A line of JSON per message.
import { createInterface } from "node:readline";
const mode = process.env.FAKE_MODE ?? "ok";
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { auth: process.env.FAKE_LOGOUT ? { logout: {} } : undefined }, authMethods: [
      { id: "login", name: "Log in with the browser", description: "Opens your browser" },
      { id: "term", name: "Log in in a terminal", type: "terminal", args: ["auth", "login"] },
    ] } });
  } else if (message.method === "authenticate") {
    if (mode === "fail") send({ id: message.id, error: { code: -32000, message: "Login failed: wrong account" } });
    else if (mode === "slow") { /* never answers: Cancel must end the wait */ }
    else if (mode === "device") {
      process.stderr.write("Open https://example.test/device and enter the code ABCD-EFGH\n");
      // Long enough for the card to show the wait and the code before the agent confirms.
      setTimeout(() => send({ id: message.id, result: {} }), 3000);
    } else send({ id: message.id, result: {} });
  } else if (message.method === "logout") send({ id: message.id, result: {} });
});
