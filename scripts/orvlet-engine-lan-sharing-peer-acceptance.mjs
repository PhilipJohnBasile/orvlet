#!/usr/bin/env node
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import readline from "node:readline/promises";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const MAX_MODEL_LIST_BYTES = 1024 * 1024;
const MAX_CHAT_STREAM_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 180_000;
const LAN_KEY_PATTERN = /^orvlet-lan-[0-9a-f]{64}$/u;

export function isLocalNetworkIPv4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function parseLanBaseUrl(value) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter the full LAN address shown in the sharing card.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The sharing address must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("The sharing address must not contain credentials, a query, or a fragment.");
  }
  if (url.pathname.replace(/\/$/u, "") !== "/v1") {
    throw new Error("The sharing address must end in /v1.");
  }
  url.pathname = "/v1/";
  return url;
}

export function parseModelIds(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.data)) {
    throw new Error("The peer did not return an OpenAI-compatible model list.");
  }
  const ids = [...new Set(payload.data.flatMap((entry) => (typeof entry?.id === "string" && entry.id.trim() ? [entry.id.trim()] : [])))];
  if (ids.length === 0) throw new Error("The peer returned no available model IDs.");
  return ids;
}

export function parseChatEvent(data) {
  if (data === "[DONE]") return { done: true, content: "" };
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    throw new Error("The peer returned an invalid streamed response.");
  }
  const content = event?.choices?.[0]?.delta?.content;
  return { done: false, content: typeof content === "string" ? content : "" };
}

function promptLine(label) {
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return terminal.question(label).finally(() => terminal.close());
}

/**
 * Reads a line without echo. When it finishes, the input is paused again, so the helper exits on its
 * own once it has reported the result (a flowing stdin would keep it running).
 */
export function promptHidden(label, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return Promise.reject(new Error("The LAN key must be entered at an interactive terminal so it is not echoed."));
  }
  const wasRaw = input.isRaw === true;
  input.setRawMode(true);
  input.resume();
  output.write(label);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      input.off("data", onData);
      input.setRawMode(wasRaw);
      input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const byte of chunk) {
        if (byte === 3) return finish(new Error("Cancelled."));
        if (byte === 10 || byte === 13) return finish();
        if (byte === 8 || byte === 127) value = value.slice(0, -1);
        else if (byte >= 32 && byte <= 126) value += String.fromCharCode(byte);
      }
    };
    input.on("data", onData);
  });
}

function currentIPv4Addresses() {
  return new Set(
    Object.values(os.networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => entry.family === "IPv4" || entry.family === 4)
      .map((entry) => entry.address),
  );
}

async function resolvePeerAddress(hostname) {
  if (isIP(hostname) === 6) throw new Error("The LAN sharing listener accepts IPv4 addresses only.");
  const resolved = isIP(hostname) === 4 ? [{ address: hostname, family: 4 }] : await lookup(hostname, { all: true, verbatim: true });
  const ipv4 = resolved.filter((entry) => entry.family === 4 && isLocalNetworkIPv4(entry.address));
  if (ipv4.length === 0 || resolved.some((entry) => entry.family === 4 && !isLocalNetworkIPv4(entry.address))) {
    throw new Error("The address must resolve only to a local-network IPv4 address of the sharing Mac.");
  }
  const own = currentIPv4Addresses();
  if (ipv4.some((entry) => own.has(entry.address))) {
    throw new Error("This address belongs to this Mac. Run the check from the other Mac on the network.");
  }
  return ipv4[0].address;
}

function buildEndpoint(baseUrl, suffix) {
  return new URL(suffix, baseUrl);
}

function safeErrorText(error) {
  if (error?.code === "ECONNREFUSED") return "The peer refused the connection. Check that sharing is on and that the address and port are current.";
  if (error?.code === "ETIMEDOUT" || error?.code === "ESOCKETTIMEDOUT") return "The peer did not answer in time. Check the network and the serving Mac's firewall.";
  if (error?.code === "ENETUNREACH" || error?.code === "EHOSTUNREACH") return "The peer is unreachable from this Mac. Check Wi-Fi, VPN, and client isolation settings.";
  if (error?.code === "CERT_HAS_EXPIRED" || error?.code === "ERR_TLS_CERT_ALTNAME_INVALID" || error?.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return "HTTPS certificate validation failed. Re-export the certificate shown by the serving Mac and try again.";
  }
  return error instanceof Error ? error.message : "The peer request failed.";
}

function requestJson(url, { key, ca, peerAddress }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(
      url,
      {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${key}`, connection: "close" },
        ...(ca ? { ca } : {}),
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [{ address: peerAddress, family: 4 }]);
          else callback(null, peerAddress, 4);
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_MODEL_LIST_BYTES) request.destroy(new Error("The peer's model list is too large."));
          else chunks.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode !== 200) return reject(new Error(`The peer returned HTTP ${response.statusCode ?? "unknown"} for the model list.`));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error("The peer's model list was not valid JSON."));
          }
        });
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(Object.assign(new Error("The peer request timed out."), { code: "ETIMEDOUT" })));
    request.on("error", reject);
    request.end();
  });
}

function requestStream(url, { key, ca, peerAddress, model }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const body = JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with exactly: ORVLET_LAN_PEER_ACCEPTED." }],
      max_tokens: 48,
      temperature: 0,
      stream: true,
    });
    const request = transport.request(
      url,
      {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          connection: "close",
        },
        ...(ca ? { ca } : {}),
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [{ address: peerAddress, family: 4 }]);
          else callback(null, peerAddress, 4);
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          return response.on("end", () => reject(new Error(`The peer returned HTTP ${response.statusCode ?? "unknown"} for chat. Check that the listed model is loaded and the key is current.`)));
        }
        if (!String(response.headers["content-type"] ?? "").toLowerCase().includes("text/event-stream")) {
          response.resume();
          return response.on("end", () => reject(new Error("The peer answered, but did not return a streamed response.")));
        }

        const decoder = new StringDecoder("utf8");
        let lineBuffer = "";
        let eventData = [];
        let bytes = 0;
        let output = "";
        let sawEvent = false;
        let sawDone = false;
        let parseError;
        const finishEvent = () => {
          if (eventData.length === 0 || parseError) return;
          try {
            const event = parseChatEvent(eventData.join("\n"));
            if (event.done) sawDone = true;
            if (event.content) output += event.content;
            sawEvent = true;
          } catch (error) {
            parseError = error;
          }
          eventData = [];
        };
        const consume = (text) => {
          lineBuffer += text;
          let newline;
          while ((newline = lineBuffer.indexOf("\n")) !== -1) {
            const line = lineBuffer.slice(0, newline).replace(/\r$/u, "");
            lineBuffer = lineBuffer.slice(newline + 1);
            if (line === "") finishEvent();
            else if (line.startsWith("data:")) eventData.push(line.slice(5).replace(/^ /u, ""));
          }
        };
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_CHAT_STREAM_BYTES) {
            response.destroy(new Error("The peer's chat stream is too large."));
            return;
          }
          consume(decoder.write(chunk));
        });
        response.on("end", () => {
          consume(decoder.end());
          if (lineBuffer) {
            const line = lineBuffer.replace(/\r$/u, "");
            if (line.startsWith("data:")) eventData.push(line.slice(5).replace(/^ /u, ""));
          }
          finishEvent();
          if (parseError) return reject(parseError);
          if (!sawEvent || !sawDone || !output.trim()) return reject(new Error("The peer did not complete a streamed chat response with text."));
          resolve(output.trim());
        });
        response.on("aborted", () => reject(new Error("The peer closed the chat stream before it completed.")));
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(Object.assign(new Error("The peer chat timed out."), { code: "ETIMEDOUT" })));
    request.on("error", reject);
    request.end(body);
  });
}

async function readCertificate() {
  const path = (await promptLine("Path to the exported public certificate PEM: ")).trim();
  if (!path) throw new Error("An exported certificate is required for HTTPS.");
  const pem = await readFile(path, "utf8");
  if (!pem.includes("-----BEGIN CERTIFICATE-----") || /-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/u.test(pem)) {
    throw new Error("Choose the exported public certificate PEM. Private keys are not accepted.");
  }
  let certificate;
  try {
    certificate = new X509Certificate(pem);
  } catch {
    throw new Error("The selected PEM is not a valid certificate.");
  }
  process.stdout.write(`Certificate SHA-256: ${certificate.fingerprint256}\n`);
  if ((await promptLine("Type MATCH after checking this fingerprint against the serving Mac: ")).trim() !== "MATCH") {
    throw new Error("Certificate fingerprint was not confirmed.");
  }
  return pem;
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run this helper in an interactive terminal on the second Mac.");
  const baseUrl = parseLanBaseUrl(await promptLine("Base URL from the serving Mac (including /v1): "));
  const peerAddress = await resolvePeerAddress(baseUrl.hostname);
  let ca;
  if (baseUrl.protocol === "https:") {
    ca = await readCertificate();
  } else {
    process.stdout.write("HTTP sends the LAN key and test prompt over the network in plain text.\n");
    if ((await promptLine("Type SEND KEY OVER HTTP to continue: ")).trim() !== "SEND KEY OVER HTTP") {
      throw new Error("HTTP transfer was not confirmed.");
    }
  }

  const key = await promptHidden("LAN key (input hidden): ");
  if (!LAN_KEY_PATTERN.test(key)) throw new Error("That does not look like the LAN key shown by the serving Mac.");

  process.stdout.write(`Checking the peer at ${baseUrl.hostname}:${baseUrl.port || (baseUrl.protocol === "https:" ? "443" : "80")}…\n`);
  const models = parseModelIds(await requestJson(buildEndpoint(baseUrl, "models"), { key, ca, peerAddress }));
  process.stdout.write(`Available model IDs:\n${models.map((id, index) => `  ${index + 1}. ${id}`).join("\n")}\n`);
  const selected = models.length === 1
    ? models[0]
    : models[Number((await promptLine("Model number to try: ")).trim()) - 1];
  if (!selected || !models.includes(selected)) throw new Error("Choose a model number from the list.");

  process.stdout.write("Sending one short streamed chat request…\n");
  const output = await requestStream(buildEndpoint(baseUrl, "chat/completions"), { key, ca, peerAddress, model: selected });
  process.stdout.write(`\nPeer acceptance passed for ${selected}. Streamed response:\n${output.slice(0, 4000)}\n`);
  process.stdout.write("On the serving Mac, confirm this peer address and its requests appear in the LAN clients list.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`Peer acceptance failed: ${safeErrorText(error)}\n`);
    process.exitCode = 1;
  });
}
