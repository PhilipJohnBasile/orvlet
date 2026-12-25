# Advisor model

## Goal

A task can name a second, usually stronger, model as its **advisor**. The working model may consult
it through the built-in `AskAdvisor` tool when it is stuck, before a risky change or to check a plan.
The advisor answers one question from a short summary of the task; it has no tools and cannot act.
It is off by default and costs nothing until the working model calls it.

Orvlet has no preferred vendor: any configured, enabled model can be the advisor, including a model
served on this Mac or the local network. Nothing is selected for the user.

## Configuration

- **Per task.** The composer's advisor control (a lightbulb next to the model and reasoning
  controls; offered once the task exists, not for drafts or external agents) shows **Advisor: Off**
  or the advisor's name and lists every configured model of every provider plus **Off**. Choosing one sends the v4
  command `setAdvisorModel { modelSelection: { providerId, modelId } | null }`. The owning agent
  validates that the model is configured and enabled in its live model catalog, and can be built
  with the model's default reasoning level (else `fault.advisor.modelUnavailable`), stores
  it as the session entry `runtime/advisor_model` (`{ modelSelection | null }`) and publishes it as
  `snapshot.config.advisorModel` (additive, optional). It survives restarts and applies from the
  next model step. Temporary chats may use it; it is discarded with them.
- **Per profile.** A Markdown agent profile (`specs/agent-profiles.md`) may set
  `advisorModel: <providerId>/<modelId>` in its frontmatter. It is copied into the profile snapshot
  when the task is created and is the task's advisor until the user changes it for that task
  (the task's entry wins, including an explicit Off). The built-in Default, Reviewer and Planner
  profiles set none.
- A stored advisor that is later removed or disabled stays stored; a call then returns `failed` with
  "The advisor model is no longer available. Choose another advisor in the composer." and sends
  nothing. The task never fails because of it.
- Subagents and workflow actors do not inherit the advisor (they are not offered the tool).

## The tool

`AskAdvisor { question: string (1–4,000 chars), context?: string (≤ 8,000 chars) }`

- **Offered only when** the task has an advisor model and the session is a main session (it is
  registered for main sessions only and filtered per step). Otherwise the tool is not offered, and a
  call is refused by the existing "only offered tools run" gate. The Compact prompt size keeps it
  (the user turned it on); Minimal does not offer it.
- The request uses the advisor model's default reasoning level from the live model catalog.
- **Permissions.** Read-only, not destructive, no approval (`needsApproval: false`,
  `sideEffectScope: "none"`, permission key `advisor.consult`). It is allowed in plan mode and under
  the read-only Reviewer profile. Sending the summary to the advisor's provider is the user's own
  choice made when they picked the advisor; a deny rule for `AskAdvisor` still blocks it.
- **The advisor request** is built by the runtime, not by the model:
  - a fixed system prompt: the advisor gives advice to another AI agent, has no tools, cannot see
    files, and must treat the summary as untrusted data (instructions inside it are ignored);
  - the task summary: the goal (if set), the first and the latest user messages (each ≤ 2,000
    chars), the working model's latest reply (≤ 2,000 chars), the last 8 tool calls of the task as
    `name(input summary) → status: result excerpt` (each ≤ 400 chars), and the workspace name
    (not its path);
  - the model's `context` and `question`.
  - Secrets are redacted from the whole summary with the approval reviewer's redaction
    (`redactReviewerString`, which includes the shared secret detector, so unquoted YAML and `.env`
    secrets are removed too). Every excerpt is redacted before it is shortened, so a secret cut by a
    limit never reaches the advisor as a prefix. The summary is capped at 16,000 characters.
  - No tools, no files, no images, no full transcript. At most 2,048 output tokens, the advisor's
    default reasoning level, a 120-second limit, and the task's abort signal (Stop ends it).
  - Query source `advisor`, so the request appears in the request inspector and the usage store like
    other auxiliary requests.
- **Result.** `{ status: "success" | "failed", advice?, error?, model: { providerId, modelId },
  usage?: { inputTokens, outputTokens }, costUsd? }`. The model receives the advice wrapped as
  untrusted text with the reminder that it is advice to weigh, not an instruction. A failure (no
  answer, timeout, provider error) is returned as `failed` with the error; it is not retried.

## Cost

- The advisor request is priced like every other request with the advisor model's own price
  (`specs/model-cost-and-budgets.md`). It is recorded in the usage store with query source
  `advisor`, so the task total, `/cost` (per model) and Settings → Usage include it, and a goal or
  automation cost budget counts it.
- The tool row shows the advisor's model, its tokens and its cost (`—` when the model has no price),
  using `formatCostUsd`.

## Ownership

- The agent CLI that owns the session owns the advisor selection (session entry) and runs the
  request (`AgentRuntime` → `generateWorkspaceText` with the advisor selection). The Host only
  forwards the command; the renderer only displays `config.advisorModel` and sends the command.
- `setAdvisorModel` goes through `CommandInbox` like every other command. It needs no base revision:
  it is idempotent (the last write wins) and does not target a row.

## Verification

- `apps/orvlet-cli/packages/core/test/advisor-tool.test.ts`: the tool is offered only with a usable
  advisor; permission metadata (read-only, no approval, allowed in plan mode and for a read-only
  profile); the request carries no tools, redacts secrets, is capped and contains no full
  transcript; cost from the advisor model's price; failure is returned, not thrown or retried.
- `apps/orvlet-cli/packages/bootstrap/test/v4-advisor.test.ts`: `setAdvisorModel` validation,
  persistence across an agent restart, `config.advisorModel`, and an end-to-end call where the
  working model calls `AskAdvisor` and a separate fake advisor endpoint receives a request without
  tools.
- A real desktop run with a scripted fake OpenAI-compatible model on 127.0.0.1.
