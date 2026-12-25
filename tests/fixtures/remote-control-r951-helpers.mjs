// Row 951 fixture helpers: one HTTPS call against the real listener and task/pair drivers.
// Split from remote-control-two-window-r951.mjs for the repository file-size governance cap.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";

export function createR951Call({ address, port }) {
  /** One HTTPS call against the listener; the certificate fingerprint is verified by the caller. */
  function call({ method = "GET", path, token, body } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = httpsRequest(
        {
          host: address,
          port,
          method,
          path,
          // Fresh agent per call: a resumed TLS session can report an empty peer certificate.
          agent: false,
          rejectUnauthorized: false,
          headers: {
            host: `${address}:${port}`,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const cert = res.socket?.getPeerCertificate?.() ?? {};
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch {}
            resolve({
              status: res.statusCode,
              body: parsed,
              text,
              fingerprint256: cert.fingerprint256 ?? null,
              fingerprint: cert.fingerprint ?? null,
            });
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(30_000, () => req.destroy(new Error(`timed out: ${method} ${path}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }
  return call;
}

export async function sendTask(page, prompt, answer) {
  const input = page.getByTestId("v4-composer-input");
  await input.waitFor({ timeout: 60_000 });
  await input.click();
  await input.fill(prompt);
  await page.getByTestId("v4-composer-send").click();
  // A "No project" window may ask before starting a temporary chat; accept it when shown.
  const confirm = page
    .locator("[role=alertdialog], [role=dialog]")
    .getByRole("button", { name: /^(Continue|Start|Confirm|OK)/u })
    .first();
  await confirm
    .waitFor({ timeout: 3_000 })
    .then(() => confirm.click())
    .catch(() => {});
  await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 120_000 });
}

export async function pairClient(call, page, deviceName, settingsFingerprint) {
  await page.getByTestId("settings-remote-control-pair").click();
  const shown = (await page.getByTestId("settings-remote-control-code").innerText()).trim();
  const code = shown.replace(/[^A-Za-z0-9]/gu, "");
  const paired = await call({ method: "POST", path: "/api/v1/pair", body: { code, deviceName } });
  assert.equal(paired.status, 200, `pairing ${deviceName}: ${paired.text}`);
  assert.equal(
    paired.fingerprint256?.replaceAll(":", "").toLowerCase(),
    settingsFingerprint.replaceAll(":", "").toLowerCase(),
    "the served certificate matches the fingerprint Settings shows (pinned)",
  );
  const token = paired.body?.token ?? paired.body?.deviceToken;
  assert.ok(token, `pairing ${deviceName} returned a device token`);
  return { token, code };
}
