// A phone-sized browser for remote-control-phone-start.mjs: a separate Chromium (Chrome for
// Testing, ORVLET_PHONE_BROWSER_EXECUTABLE) emulating an iPhone (viewport, touch, user agent) opens
// the page Main serves and does what the person does: pin the certificate, type the pairing code,
// open New task, write a prompt and press Start task. It only uses the page's own controls.
// Pinning: the leaf certificate's SHA-256 must equal the fingerprint Settings shows, and the browser
// then trusts exactly that public key (--ignore-certificate-errors-spki-list), like accepting the
// warning for this address after comparing fingerprints.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { chromium, devices } = require("playwright-core");

function leafCertificate(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, servername: "localhost", rejectUnauthorized: false }, () => {
      const raw = socket.getPeerCertificate(false).raw;
      socket.end();
      resolve(new X509Certificate(raw));
    });
    socket.once("error", reject);
  });
}

export async function startTaskFromPhoneBrowser({ executablePath, port, code, settingsFingerprint, prompt, answer, directory }) {
  const certificate = await leafCertificate(port);
  const normalize = (value) => value.replace(/:/gu, "").toLowerCase();
  assert.equal(normalize(certificate.fingerprint256), normalize(settingsFingerprint), "the served certificate is the one Settings shows");
  const spki = createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const browser = await chromium.launch({ executablePath, headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  const receipt = { userAgent: devices["iPhone 15"].userAgent, steps: [] };
  try {
    const context = await browser.newContext({ ...devices["iPhone 15"] });
    const page = await context.newPage();
    const url = `https://127.0.0.1:${port}/#fp=${settingsFingerprint}`;
    const response = await page.goto(url);
    assert.equal(response?.status(), 200);
    await page.locator("#code").waitFor();
    receipt.pairPageText = (await page.locator("body").innerText()).slice(0, 600);
    await page.screenshot({ path: join(directory, "phone-pair.png") });
    await page.locator("#code").tap();
    await page.keyboard.type(code);
    await page.getByRole("button", { name: "Pair", exact: true }).tap();
    receipt.steps.push("paired with the code typed on the page");
    await page.locator("#new-task").waitFor({ timeout: 30_000 });
    await page.locator("#new-task").tap();
    await page.locator("#new-project").waitFor({ timeout: 30_000 });
    receipt.projects = await page.locator("#new-project option").allInnerTexts();
    receipt.models = await page.locator("#new-model option").allInnerTexts();
    receipt.modeLine = await page.getByText(/^Runs in Ask before changes/u).innerText();
    await page.locator("#prompt").tap();
    await page.keyboard.type(prompt);
    await page.screenshot({ path: join(directory, "phone-new-task.png") });
    await page.locator("#start-task").tap();
    receipt.steps.push("started a task from New task");
    // The task stops for an approval on the Mac; the phone shows it but this run does not answer it.
    const pending = page.getByText(/Approve once|Approve on your Mac/u).first();
    await pending.waitFor({ timeout: 90_000 });
    receipt.pendingOnPhone = (await pending.innerText()).trim();
    await page.screenshot({ path: join(directory, "phone-approval.png") });
    await page.getByText(answer, { exact: true }).waitFor({ timeout: 90_000 });
    receipt.taskPageText = (await page.locator("body").innerText()).slice(0, 800);
    await page.screenshot({ path: join(directory, "phone-task.png") });
    receipt.steps.push("the phone shows the new task and its answer");
    return receipt;
  } finally {
    await browser.close();
  }
}
