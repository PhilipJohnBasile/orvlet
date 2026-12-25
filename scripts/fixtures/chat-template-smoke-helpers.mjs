import assert from "node:assert/strict";
import { spawn } from "node:child_process";

export async function helperAcceptance({ binary, modelPath, format, source }) {
  const large = "{#" + "padding".repeat(12_000) + "#}" + source;
  const input = {
    modelPath,
    format,
    sources: { default: large, tool_use: source },
    checkTools: true,
  };
  const validate = (request) =>
    new Promise((resolveReply, reject) => {
      const helper = spawn(binary, ["--validate-chat-template"], {
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "",
        error = "";
      const deadline = setTimeout(() => helper.kill("SIGKILL"), 20_000);
      helper.stdout.on("data", (chunk) => {
        output += chunk;
      });
      helper.stderr.on("data", (chunk) => {
        error = (error + chunk).slice(-2048);
      });
      helper.once("error", reject);
      helper.once("exit", (code, signal) => {
        clearTimeout(deadline);
        if (code !== 0)
          return reject(new Error(`Effective-source helper failed ${code}/${signal}: ${error}`));
        try {
          resolveReply(JSON.parse(output));
        } catch (failure) {
          reject(failure);
        }
      });
      helper.stdin.end(JSON.stringify(request));
    });
  const preview = await validate(input);
  assert.ok(preview.result?.checks.length >= 4, JSON.stringify(preview.error));
  const body = {
    messages: [{ role: "user", content: "Hello." }],
    tools: [],
    tool_choice: "none",
    enable_thinking: false,
    additionalContext: { enable_thinking: false },
  };
  const actual = await validate({ ...input, mode: "render", renderJSON: JSON.stringify(body) });
  assert.ok(
    format === "mlx" ? actual.tokens?.length > 0 : actual.plan?.length > 0,
    JSON.stringify(actual.error),
  );
  return {
    format,
    installedBytes: Buffer.byteLength(large),
    toolOverrideBytes: Buffer.byteLength(source),
    checks: preview.result.checks.length,
    actualRuntime: true,
  };
}
export async function wireAcceptance({ endpoint, token, post, model }) {
  const messages = [{ role: "user", content: "Say hello briefly." }];
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const statusResponse = await fetch(endpoint + "/v1/models/status", { headers });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  const health = await fetch(endpoint + "/health", { headers });
  const results = [];
  for (const [name, path, body] of [
    ["OpenAI", "/v1/chat/completions", { model, messages, max_tokens: 24, temperature: 0 }],
    ["Anthropic", "/v1/messages", { model, messages, max_tokens: 24, temperature: 0 }],
    ["Ollama", "/api/chat", { model, messages, options: { num_predict: 24, temperature: 0 } }],
  ]) {
    const plain = await post(path, { ...body, stream: false });
    assert.equal(plain.status, 200);
    const text =
      name === "OpenAI"
        ? plain.value.choices[0].message.content
        : name === "Anthropic"
          ? plain.value.content
              .filter((x) => x.type === "text")
              .map((x) => x.text)
              .join("")
          : plain.value.message.content;
    assert.ok(text.trim());
    const response = await fetch(endpoint + path, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, stream: true }),
      signal: AbortSignal.timeout(90_000),
    });
    assert.equal(response.status, 200);
    const bytes = await response.text();
    const events =
      name === "Ollama"
        ? bytes.trim().split("\n").map(JSON.parse)
        : bytes
            .split("\n")
            .filter((x) => x.startsWith("data: ") && x !== "data: [DONE]")
            .map((x) => JSON.parse(x.slice(6)));
    const output = events
      .map((x) =>
        name === "OpenAI"
          ? (x.choices?.[0]?.delta?.content ?? "")
          : name === "Anthropic"
            ? (x.delta?.text ?? "")
            : (x.message?.content ?? ""),
      )
      .join("");
    assert.ok(output.trim());
    assert.ok(
      name === "OpenAI"
        ? bytes.includes("data: [DONE]")
        : name === "Anthropic"
          ? events.some((x) => x.type === "message_stop")
          : events.at(-1).done === true,
    );
    results.push({
      name,
      route: path,
      nonstreamCharacters: text.length,
      streamCharacters: output.length,
      events: events.length,
    });
  }
  return {
    model,
    statusRoute: { route: "/v1/models/status", state: status.state },
    healthRoute: { route: "/health", status: health.status },
    results,
  };
}

export async function thinkingAcceptance({ post, model, messages, applied }) {
  const thinking = { chat_template_kwargs: { enable_thinking: true } };
  const thinkingTurn = await post("/v1/chat/completions", {
    model: model.id,
    messages,
    ...thinking,
    max_tokens: 64,
    temperature: 0,
  });
  assert.equal(thinkingTurn.status, 200);
  assert.notEqual(thinkingTurn.value.usage.prompt_tokens, applied.value.tokens);
  assert.ok(thinkingTurn.value.choices[0].message.reasoning_content?.length > 0);
}
