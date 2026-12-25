// A real-model coding agent for `orvlet eval --multi-turn-bench` (row 1986) and the tool-profile
// comparison (row 1983). Any loopback OpenAI-compatible chat endpoint with tool calling works
// (for example `llama-server --jinja`). The agent sees only its system prompt, the user message and
// the tools below; every workspace access stays inside the run's disposable temporary directory.
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { CodingAgent } from "./types.js";

export type RealAgentToolProfile = "coding-agent" | "bash-only";

export interface RealAgentUsage {
  promptTokens: number;
  completionTokens: number;
  requests: number;
  toolCalls: number;
}

export interface RealAgentOptions {
  endpoint: string;
  model?: string;
  profile?: RealAgentToolProfile;
  maxSteps?: number;
  temperature?: number;
  /** Called after every model request, for a live trace and the receipt. */
  onStep?: (step: { index: number; toolCalls: string[]; answer: string }) => void;
}

interface ChatMessage {
  role: string;
  content?: string | null;
  tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

const MAX_TOOL_OUTPUT = 8_000;
const COMMAND_TIMEOUT_MS = 60_000;

const SYSTEM_PROMPT = [
  "You are a coding agent working in a small Node.js project. Use the tools to read files, change files and run the tests.",
  "Read a file before editing it. Preserve every existing export and every existing test; add the requested behaviour instead of rewriting unrelated code.",
  "A hidden acceptance test is written after you finish each request; it checks the request's exact observable behaviour, so keep every earlier feature working.",
  "Run `node --test` after an edit when the project has tests. When the request is complete, reply with one short sentence and no tool call.",
].join(" ");

const TOOL_DEFINITIONS = {
  read_file: {
    description: "Read one UTF-8 file in the project.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  write_file: {
    description: "Write a whole UTF-8 file in the project. Creates missing folders.",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  },
  edit_file: {
    description: "Replace the first exact occurrence of old_text with new_text in a file.",
    parameters: { type: "object", properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] },
  },
  list_files: {
    description: "List project files (recursively, bounded).",
    parameters: { type: "object", properties: { folder: { type: "string" } } },
  },
  search: {
    description: "Find a plain text occurrence in project files.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  run_command: {
    description: "Run one shell command in the project folder and return its combined output.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
} as const;

export function loopbackBenchEndpoint(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("The real-model bench endpoint must be an http loopback address.");
  }
  return raw.replace(/\/+$/u, "");
}

export function realAgentTools(profile: RealAgentToolProfile): Array<{ type: "function"; function: { name: string; description: string; parameters: unknown } }> {
  const names = profile === "bash-only" ? (["run_command"] as const) : (["read_file", "write_file", "edit_file", "list_files", "search", "run_command"] as const);
  return names.map((name) => ({ type: "function", function: { name, description: TOOL_DEFINITIONS[name].description, parameters: TOOL_DEFINITIONS[name].parameters } }));
}

function inside(root: string, path: string): string {
  const full = resolve(root, path);
  if (full !== root && !full.startsWith(root + sep)) throw new Error(`The path leaves the project: ${path}`);
  return full;
}

function clipped(text: string): string {
  return text.length > MAX_TOOL_OUTPUT ? `${text.slice(0, MAX_TOOL_OUTPUT)}\n[output truncated]` : text;
}

function runShell(root: string, command: string): Promise<string> {
  return new Promise((done) => {
    execFile("/bin/sh", ["-lc", command], { cwd: root, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH ?? "", HOME: root } }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      done(clipped(`exit ${code}\n${stdout}${stderr}`));
    });
  });
}

async function walk(root: string, folder: string, out: string[], depth: number): Promise<void> {
  if (out.length >= 200 || depth > 4) return;
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(root, path, out, depth + 1);
    else out.push(path);
    if (out.length >= 200) return;
  }
}

export async function callTool(root: string, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    switch (name) {
      case "read_file":
        return clipped(await readFile(inside(root, String(args.path ?? "")), "utf8"));
      case "write_file": {
        const path = inside(root, String(args.path ?? ""));
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, String(args.content ?? ""));
        return `wrote ${path.slice(root.length + 1)}`;
      }
      case "edit_file": {
        const path = inside(root, String(args.path ?? ""));
        const current = await readFile(path, "utf8");
        const oldText = String(args.old_text ?? "");
        if (!oldText || !current.includes(oldText)) return "old_text was not found; read the file and try again";
        await writeFile(path, current.replace(oldText, String(args.new_text ?? "")));
        return `edited ${path.slice(root.length + 1)}`;
      }
      case "list_files": {
        const out: string[] = [];
        await walk(root, String(args.folder ?? "").replace(/^\.?\/?/u, ""), out, 0);
        return out.join("\n") || "(empty)";
      }
      case "search": {
        const text = String(args.text ?? "");
        if (!text) return "no text given";
        const files: string[] = [];
        await walk(root, "", files, 0);
        const hits: string[] = [];
        for (const file of files) {
          const body = await readFile(join(root, file), "utf8").catch(() => "");
          if (body.includes(text)) hits.push(file);
          if (hits.length >= 40) break;
        }
        return hits.join("\n") || "no match";
      }
      case "run_command":
        return await runShell(root, String(args.command ?? ""));
      default:
        return `Unknown tool ${name}.`;
    }
  } catch (error) {
    return `Tool failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function createOpenAiCodingAgent(options: RealAgentOptions): CodingAgent & { usage: RealAgentUsage } {
  const base = loopbackBenchEndpoint(options.endpoint);
  const profile = options.profile ?? "coding-agent";
  const tools = realAgentTools(profile);
  const maxSteps = options.maxSteps ?? 16;
  const usage: RealAgentUsage = { promptTokens: 0, completionTokens: 0, requests: 0, toolCalls: 0 };
  const agent: CodingAgent & { usage: RealAgentUsage } = {
    usage,
    async act(message, workspace) {
      const root = (workspace as { root?: string }).root;
      if (!root) throw new Error("The real coding agent needs the workspace root.");
      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: message },
      ];
      let answer = "";
      for (let step = 0; step < maxSteps; step += 1) {
        const response = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: options.model ?? "local",
            messages,
            tools,
            temperature: options.temperature ?? 0,
            max_tokens: 900,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: AbortSignal.timeout(300_000),
        });
        if (!response.ok) throw new Error(`Model endpoint answered ${response.status}.`);
        const body = (await response.json()) as {
          choices: Array<{ message: ChatMessage }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        usage.requests += 1;
        usage.promptTokens += body.usage?.prompt_tokens ?? 0;
        usage.completionTokens += body.usage?.completion_tokens ?? 0;
        const reply = body.choices[0]!.message;
        messages.push({ role: "assistant", content: reply.content ?? "", tool_calls: reply.tool_calls });
        answer = reply.content ?? answer;
        const calls = reply.tool_calls ?? [];
        options.onStep?.({ index: step, toolCalls: calls.map((call) => call.function.name), answer: (reply.content ?? "").slice(0, 200) });
        if (calls.length === 0) return answer.replace(/<think>[\s\S]*?<\/think>/gu, "").trim();
        for (const call of calls) {
          usage.toolCalls += 1;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
          } catch {
            // A malformed argument object is reported to the model like any other tool failure.
          }
          const output = await callTool(root, call.function.name, args);
          messages.push({ role: "tool", tool_call_id: call.id, content: output });
        }
      }
      return answer;
    },
  };
  return agent;
}
