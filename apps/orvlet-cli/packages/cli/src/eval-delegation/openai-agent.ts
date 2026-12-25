// A real-model main agent for the delegation bench: any loopback OpenAI-compatible chat endpoint with tool calling
// (for example llama-server --jinja). The model sees only the prompt, the subagents on offer and two tools.
import type { DelegationAgent } from "./types.js";

const MAX_STEPS = 6;

export function loopbackEndpoint(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("The delegation bench model endpoint must be an http loopback address.");
  }
  return raw.replace(/\/+$/u, "");
}

interface ChatMessage { role: string; content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string }

export function createOpenAiDelegationAgent(options: { endpoint: string; model?: string }): DelegationAgent {
  const base = loopbackEndpoint(options.endpoint);
  return {
    async run(scenario, tools) {
      const offers = scenario.subagents.map((s) => `- ${s.name}: ${s.description}`).join("\n");
      const servers = scenario.servers.length ? scenario.servers.join(", ") : "none";
      const messages: ChatMessage[] = [
        {
          role: "system",
          content: [
            "You are the main agent. Decide yourself whether to do the work directly or hand it to a subagent.",
            "Delegate when the work is bulk or spans several MCP servers so raw output would flood your context; do cheap single lookups and tasks that need this conversation yourself.",
            `Subagents on offer:\n${offers}`,
            `MCP servers available to you: ${servers}.`,
            "The subagent has no access to this chat. Its brief must be self-contained and name the MCP calls it should run as `mcp:<server>/<tool> {json args}` (tools: tickets list_tickets/get_ticket, metrics list_metrics/get_metric, docs search_docs {\"query\":...}).",
            "Finish with a short final answer that states the findings.",
          ].join("\n\n"),
        },
        { role: "user", content: scenario.prompt },
      ];
      const toolDefs = [
        { type: "function", function: { name: "delegate", description: "Hand a task to a subagent and get its condensed result.", parameters: { type: "object", properties: { subagent: { type: "string" }, brief: { type: "string" } }, required: ["subagent", "brief"] } } },
        { type: "function", function: { name: "call_mcp", description: "Call one MCP tool directly.", parameters: { type: "object", properties: { server: { type: "string" }, tool: { type: "string" }, args: { type: "object" } }, required: ["server", "tool"] } } },
      ];
      let last = "";
      for (let step = 0; step < MAX_STEPS; step += 1) {
        const response = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: options.model ?? "local", messages, tools: toolDefs, temperature: 0, max_tokens: 1024, chat_template_kwargs: { enable_thinking: false } }),
          signal: AbortSignal.timeout(300_000),
        });
        if (!response.ok) throw new Error(`Model endpoint answered ${response.status}.`);
        const message = ((await response.json()) as { choices: Array<{ message: ChatMessage }> }).choices[0]!.message;
        messages.push({ role: "assistant", content: message.content ?? "", tool_calls: message.tool_calls });
        last = message.content ?? last;
        if (!message.tool_calls?.length) return last.replace(/<think>[\s\S]*?<\/think>/gu, "").trim();
        for (const call of message.tool_calls) {
          let output: string;
          try {
            const args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
            output = call.function.name === "delegate"
              ? await tools.delegate(String(args.subagent ?? ""), String(args.brief ?? ""))
              : call.function.name === "call_mcp"
                ? await tools.callMcp(String(args.server ?? ""), String(args.tool ?? ""), (args.args as Record<string, unknown> | undefined) ?? {})
                : `Unknown tool ${call.function.name}.`;
          } catch (error) {
            output = `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: output });
        }
      }
      return last;
    },
  };
}
