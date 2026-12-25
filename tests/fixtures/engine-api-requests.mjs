// Executes the exact copied examples; credential values remain in memory only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

export async function executeExample(source, language, key) {
  if (language === "curl") return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", source], { env: { PATH: "/usr/bin:/bin", ORVLET_API_KEY: key }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Copied cURL example timed out")); }, 90_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0) { reject(new Error(`Copied cURL failed ${code}: ${stderr.split(key).join("[redacted]").slice(-1000)}`)); return; }
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Copied cURL did not return JSON")); }
    });
  });
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  let result;
  const run = new AsyncFunction("process", "fetch", "console", source);
  await run({ env: { ORVLET_API_KEY: key } }, (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(90_000) }), { log(value) { result = value; } });
  return result;
}

export function chatEvidence(response, protocol) {
  const text = protocol === "openai" ? response.choices?.[0]?.message?.content
    : protocol === "anthropic" ? response.content?.filter((block) => block.type === "text").map((block) => block.text).join("") : response.message?.content;
  assert.equal(typeof text, "string"); assert.ok(text.trim().length > 0, "Copied chat example must generate actual answer text");
  const tokens = protocol === "openai" ? response.usage?.completion_tokens : protocol === "anthropic" ? response.usage?.output_tokens : response.eval_count;
  assert.ok(tokens > 0);
  return { outputCharacters: text.length, outputTokens: tokens, finishReason: response.choices?.[0]?.finish_reason ?? response.stop_reason ?? response.done_reason };
}
