import { openCodeQuestionForm } from "./opencode-task-form.js";
import { OpenCodeTelemetryProjector } from "./opencode-telemetry.js";
// Validate the versioned wire before producing runtime updates. Unknown events are inert.
import { z } from "zod";
import type { ExternalAgentTurnHandlers, ExternalAgentTurnResult, ExternalAgentToolCallState } from "@orvlet/contracts";
import type { OpenCodeTaskTarget } from "@orvlet/shared/opencode-server";
const record = z.record(z.string(), z.unknown());
const wireSchema = z.object({ type: z.string(), location: z.object({ directory: z.string() }).optional(), properties: record.optional(), data: record.optional() });
const permissionSchema = z.object({ id: z.string(), sessionID: z.string(), permission: z.string().optional(), action: z.string().optional(), patterns: z.array(z.string()).optional(), resources: z.array(z.string()).optional() });
export class OpenCodeTaskEvents {
  private delivered = false;
  private assistant = new Set<string>();
  private answered = new Set<string>();
  private tools = new Map<string, ExternalAgentToolCallState>();
  private parts = new Map<string, { messageID: string; type: "text" | "reasoning" }>();
  private unknownPartNotices = new Set<string>();
  private text = new Map<string, string>();
  private telemetry = new OpenCodeTelemetryProjector();
  constructor(private readonly target: OpenCodeTaskTarget, private readonly promptID: string, private readonly handlers: ExternalAgentTurnHandlers, private readonly reply: (id: string, answer: "once" | "reject") => Promise<void>, private readonly rejectQuestion: (id: string) => Promise<void>, private readonly answerQuestion: (id: string, content: Record<string, string | number | boolean | string[]>) => Promise<void>) {}
  async accept(raw: unknown, signal: AbortSignal): Promise<ExternalAgentTurnResult | undefined> {
    signal.throwIfAborted();
    const event = wireSchema.parse(raw);
    if (event.location && event.location.directory !== this.target.directory) return;
    let data = this.target.line === "1" ? event.properties : event.data;
    if (event.type === "form.created") data = record.parse(data?.form);
    if (this.target.line === "1" && event.type === "message.part.updated") {
      const part = z.object({ id: z.string(), sessionID: z.string(), messageID: z.string(), type: z.string(), text: z.string().optional(), tool: z.string().optional(), callID: z.string().optional(), state: record.optional() }).parse(data?.part);
      if (part.sessionID !== this.target.sessionID || !this.assistant.has(part.messageID)) return;
      if (part.type === "text" || part.type === "reasoning") {
        const previous = this.parts.get(part.id);
        if (previous && (previous.messageID !== part.messageID || previous.type !== part.type)) throw new Error("OpenCode changed a declared content part's identity or type.");
        this.parts.set(part.id, { messageID: part.messageID, type: part.type });
        if (part.text !== undefined) this.fullText(part.id, part.type, part.text);
      } else if (this.parts.has(part.id)) throw new Error("OpenCode changed a declared content part's type.");
      if (part.type === "tool" && part.state && part.callID && part.tool) {
        const status = z.enum(["pending", "running", "completed", "error"]).parse(part.state.status);
        this.tool(part.callID, part.tool, status === "running" ? "in_progress" : status === "error" ? "failed" : status, part.state.input, part.state.output ?? part.state.error);
      }
      return;
    }
    if (data && (event.type === "usage.limits.updated" || event.type === "session.usage.limits")) {
      if (data.sessionID === undefined || data.sessionID === this.target.sessionID) {
        this.telemetry.accept(event.type, data, this.handlers);
      }
      return;
    }
    if (!data || data.sessionID !== this.target.sessionID) {
      // 1.x message metadata nests the session id inside info.
      if (this.target.line === "1" && event.type === "message.updated") this.message(data?.info);
      return;
    }
    if (this.delivered && this.telemetry.accept(event.type, data, this.handlers)) return;
    if (event.type === "session.inbox.delivered") {
      if (data.inboxID === this.promptID) this.delivered = true;
      return;
    }
    if (event.type === "message.updated") { this.message(data.info); return; }
    if (event.type === "permission.asked") {
      if (!this.delivered) return;
      const p = permissionSchema.parse(data);
      if (this.answered.has(p.id)) return;
      this.answered.add(p.id);
      const action = p.action ?? p.permission;
      if (!action) throw new Error("OpenCode permission has no action.");
      const answer = await this.handlers.requestPermission({ hasAllowOnce: true, toolCall: { id: p.id, title: `${action}: ${(p.resources ?? p.patterns ?? []).join(", ")}`, kind: "other", status: "pending", content: [], locations: [], rawInput: data } }, signal);
      signal.throwIfAborted(); await this.reply(p.id, answer === "allow_once" ? "once" : "reject"); return;
    }
    if (event.type === "question.asked" || event.type === "form.created") {
      const id = z.string().parse(data.id);
      if (!this.delivered || this.answered.has(id)) return;
      this.answered.add(id);
      try {
        const form = openCodeQuestionForm(this.target.line, this.target.line === "1" ? data.questions : data);
        if (!this.handlers.requestForm) throw new Error("Interactive questions are unavailable.");
        const content = await this.handlers.requestForm({ message: form.message, schema: form.schema }, signal);
        signal.throwIfAborted();
        if (content) {
          const answer = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).parse(content);
          // The Host retains the original question and produces the version-specific envelope.
          await this.answerQuestion(id, answer);
        } else await this.rejectQuestion(id);
      } catch (error) {
        if (!signal.aborted) await this.rejectQuestion(id);
        throw new Error("OpenCode question could not be answered; it was rejected explicitly.", { cause: error });
      }
      return;
    }
    if (this.target.line === "2") {
      if (!this.delivered) return;
      if (event.type === "session.step.started") { this.assistant.add(z.string().parse(data.assistantMessageID)); return; }
      if (event.type === "session.text.delta" || event.type === "session.reasoning.delta") {
        const d = z.object({ assistantMessageID: z.string(), ordinal: z.number(), delta: z.string() }).parse(data);
        if (!this.assistant.has(d.assistantMessageID)) return;
        const key = `${d.assistantMessageID}:${d.ordinal}:${event.type}`;
        this.text.set(key, (this.text.get(key) ?? "") + d.delta);
        this.handlers.onUpdate({ type: event.type === "session.text.delta" ? "text" : "reasoning", text: d.delta });
      }
      if ((event.type === "session.text.ended" || event.type === "session.reasoning.ended") && this.assistant.has(z.string().parse(data.assistantMessageID))) {
        const d = z.object({ assistantMessageID: z.string(), ordinal: z.number(), text: z.string() }).parse(data);
        this.fullText(`${d.assistantMessageID}:${d.ordinal}:${event.type.replace(".ended", ".delta")}`, event.type === "session.text.ended" ? "text" : "reasoning", d.text);
      }
      if (event.type.startsWith("session.tool.") && this.assistant.has(z.string().parse(data.assistantMessageID))) {
        const id = z.string().parse(data.id);
        if (event.type === "session.tool.input.started") this.tool(id, z.string().parse(data.name), "pending");
        if (event.type === "session.tool.called") this.tool(id, this.tools.get(id)?.title ?? "Tool", "in_progress", data.input);
        if (event.type === "session.tool.success" || event.type === "session.tool.failed") this.tool(id, this.tools.get(id)?.title ?? "Tool", event.type.endsWith("success") ? "completed" : "failed", undefined, data.content ?? data.error);
      }
      if (event.type === "session.execution.failed" || event.type === "session.step.failed") throw new Error("OpenCode reported a task execution error.");
      if (event.type === "session.execution.interrupted") return { stopReason: "cancelled" };
      if (event.type === "session.execution.succeeded" && this.assistant.size > 0) return { stopReason: "end_turn" };
    } else {
      if (event.type === "message.part.delta") {
        const p = z.object({ messageID: z.string(), partID: z.string(), field: z.string(), delta: z.string() }).parse(data);
        if (this.assistant.has(p.messageID) && p.field === "text") {
          const declared = this.parts.get(p.partID);
          if (!declared || declared.messageID !== p.messageID) {
            if (this.unknownPartNotices.size < 5 && !this.unknownPartNotices.has(p.partID)) {
              this.unknownPartNotices.add(p.partID);
              this.handlers.onNotice("Ignored an OpenCode delta for an undeclared content part; waiting for its full declaration.");
            }
            return;
          }
          this.text.set(p.partID, (this.text.get(p.partID) ?? "") + p.delta);
          this.handlers.onUpdate({ type: declared.type, text: p.delta });
        }
      }
      if (event.type === "session.error") throw new Error("OpenCode reported a task execution error.");
      if (event.type === "session.idle" && this.delivered) return { stopReason: "end_turn" };
      if (event.type === "session.status" && this.delivered && z.object({ type: z.string() }).parse(data.status).type === "idle") return { stopReason: "end_turn" };
    }
    return;
  }
  private fullText(key: string, type: "text" | "reasoning", value: string) {
    const previous = this.text.get(key) ?? "";
    if (!value.startsWith(previous)) throw new Error("OpenCode replaced previously streamed content unexpectedly.");
    if (value.length > previous.length) this.handlers.onUpdate({ type, text: value.slice(previous.length) });
    this.text.set(key, value);
  }
  private tool(id: string, title: string, status: ExternalAgentToolCallState["status"], input?: unknown, output?: unknown) {
    const previous = this.tools.get(id);
    const state: ExternalAgentToolCallState = { ...previous, id, title, kind: "other", status, content: output === undefined ? previous?.content ?? [] : [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }], locations: [], ...(input === undefined ? {} : { rawInput: input }), ...(output === undefined ? {} : { rawOutput: output }) };
    this.tools.set(id, state); this.handlers.onUpdate({ type: "tool_call", toolCall: state });
    this.telemetry.inspectToolResult(title, status, input, output, this.handlers);
  }
  private message(raw: unknown) {
    const info = z.object({ id: z.string(), sessionID: z.string(), role: z.string(), parentID: z.string().optional() }).parse(raw);
    if (info.sessionID !== this.target.sessionID) return;
    if (info.role === "assistant" && info.parentID === this.promptID) { this.assistant.add(info.id); this.delivered = true; }
  }
}
