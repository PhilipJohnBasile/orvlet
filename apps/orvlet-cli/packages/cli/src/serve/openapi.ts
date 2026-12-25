// OpenAPI 3.1 description of the `orvlet serve` HTTP API (specs/headless-server.md, "HTTP API").
const json = (schema: Record<string, unknown>) => ({ content: { "application/json": { schema } } });
const ok = (description: string, schema: Record<string, unknown> = { type: "object" }) => ({ description, ...json(schema) });
const errors = {
  "400": ok("Invalid parameters", { $ref: "#/components/schemas/Error" }),
  "401": ok("Missing or invalid token", { $ref: "#/components/schemas/Error" }),
  "403": ok("Role, grant, Host or Origin refused", { $ref: "#/components/schemas/Error" }),
  "404": ok("Not found", { $ref: "#/components/schemas/Error" }),
  "429": ok("Too many runs or locked out", { $ref: "#/components/schemas/Error" }),
  "503": ok("The server is shutting down (error.code shutting_down)", { $ref: "#/components/schemas/Error" }),
};
const runId = { name: "runId", in: "path", required: true, schema: { type: "string" } };
const grantHeader = { name: "X-Orvlet-Run-Grant", in: "header", required: true, schema: { type: "string" } };

export const OPENAPI_DOCUMENT = {
  openapi: "3.1.0",
  info: {
    title: "Orvlet headless server",
    version: "1",
    description:
      "Local API of `orvlet serve`. Loopback only; every route except health and this document needs `Authorization: Bearer <device token>`. Changing a run also needs its signed grant.",
  },
  servers: [{ url: "http://127.0.0.1:4747" }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    schemas: {
      Error: {
        type: "object",
        properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] } },
      },
      Run: {
        type: "object",
        properties: {
          id: { type: "string" },
          agentId: { type: "string" },
          cwd: { type: "string" },
          mode: { enum: ["build", "edit", "plan"] },
          status: { enum: ["starting", "running", "idle", "closed", "failed"] },
          sessionId: { type: "string" },
          owner: { type: "object", properties: { deviceId: { type: "string" }, name: { type: "string" } } },
          pendingApprovals: { type: "array", items: { $ref: "#/components/schemas/Approval" } },
          queuedMessages: { type: "integer" },
          queuedMessageIds: { type: "array", items: { type: "string" } },
          lastStopReason: { type: "string" },
          lastTerminalReason: {
            enum: ["completed", "interrupted", "max_turns", "budget_exhausted", "api_error", "malformed_tool_use", "structured_output_retries_exhausted", "setup_failure"],
          },
          error: { type: "string" },
        },
      },
      Approval: {
        type: "object",
        properties: {
          approvalId: { type: "string" },
          toolCallId: { type: "string" },
          title: { type: "string" },
          options: {
            type: "array",
            items: { type: "object", properties: { optionId: { type: "string" }, name: { type: "string" }, kind: { type: "string" } } },
          },
        },
      },
      Event: {
        type: "object",
        properties: { seq: { type: "integer" }, type: { type: "string" }, at: { type: "string" }, data: { type: "object" } },
      },
    },
  },
  paths: {
    "/v1/health": { get: { security: [], responses: { "200": ok("Server is up") } } },
    "/v1/openapi.json": { get: { security: [], responses: { "200": ok("This document") } } },
    "/v1/agents": { get: { summary: "List main-agent profiles (view)", responses: { "200": ok("Agents"), ...errors } } },
    "/v1/agents/{agentId}/run": {
      post: {
        summary: "Start a run (start)",
        parameters: [{ name: "agentId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: json({
          type: "object",
          required: ["prompt"],
          properties: {
            prompt: { type: "string" },
            cwd: { type: "string" },
            mode: { enum: ["build", "edit", "plan"] },
            environment: { type: "string" },
            sessionId: { type: "string" },
          },
        }),
        responses: {
          "201": ok("The run and its grant", { type: "object", properties: { run: { $ref: "#/components/schemas/Run" }, grant: { type: "string" } } }),
          ...errors,
        },
      },
    },
    "/v1/runs": { get: { summary: "List runs (view)", responses: { "200": ok("Runs"), ...errors } } },
    "/v1/runs/{runId}": {
      get: { summary: "One run (view)", parameters: [runId], responses: { "200": ok("Run"), ...errors } },
      delete: { summary: "Close the run (start + grant)", parameters: [runId, grantHeader], responses: { "200": ok("Closed"), ...errors } },
    },
    "/v1/runs/{runId}/events": {
      get: {
        summary: "Events after a sequence number; SSE with Accept: text/event-stream (view)",
        parameters: [
          runId,
          { name: "after", in: "query", schema: { type: "integer" } },
          {
            name: "reinit",
            in: "query",
            description: "1 re-initializes a resumed stream: the run state and every pending approval are delivered again (approval_requested with redelivered: true).",
            schema: { type: "integer", enum: [0, 1] },
          },
        ],
        responses: {
          "200": ok("Events; notices (history_truncated, and with reinit run_state and pending approvals) are for this reader only", {
            type: "object",
            properties: {
              events: { type: "array", items: { $ref: "#/components/schemas/Event" } },
              notices: { type: "array", items: { $ref: "#/components/schemas/Event" } },
            },
          }),
          ...errors,
        },
      },
    },
    "/v1/runs/{runId}/messages": {
      post: {
        summary: "Send a message; its lifecycle (queued, started, completed, cancelled, discarded, refused) arrives as message_state events (start + grant)",
        parameters: [runId, grantHeader],
        requestBody: json({
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string" },
            messageId: { type: "string", description: "Your id for the message; unique per run." },
            mode: { enum: ["queue", "steer"], description: "steer joins the running turn." },
            merge: { type: "boolean", description: "Consecutive queued messages that allow it are answered by one turn." },
          },
        }),
        responses: { "202": ok("Accepted: { accepted, messageId, state, run }"), ...errors },
      },
    },
    "/v1/runs/{runId}/messages/{messageId}": {
      delete: {
        summary: "Cancel a message that is still queued (start + grant)",
        parameters: [runId, { name: "messageId", in: "path", required: true, schema: { type: "string" } }, grantHeader],
        responses: { "200": ok("Cancelled"), ...errors },
      },
    },
    "/v1/runs/{runId}/approvals/{approvalId}": {
      post: {
        summary: "Answer a pending approval with one of its options, or null to deny (start + grant)",
        parameters: [runId, { name: "approvalId", in: "path", required: true, schema: { type: "string" } }, grantHeader],
        requestBody: json({ type: "object", properties: { optionId: { type: ["string", "null"] } } }),
        responses: { "200": ok("Answered"), ...errors },
      },
    },
    "/v1/runs/{runId}/cancel": {
      post: {
        summary: "Interrupt the running turn; queued messages run next unless cancelQueued is true (start + grant)",
        parameters: [runId, grantHeader],
        requestBody: json({ type: "object", properties: { cancelQueued: { type: "boolean" } } }),
        responses: { "200": ok("Cancelled"), ...errors },
      },
    },
    "/v1/runs/{runId}/grant": { post: { summary: "A grant for the calling admin device (admin)", parameters: [runId], responses: { "200": ok("Grant"), ...errors } } },
    "/v1/dot": {
      get: {
        summary: "The bot of this machine and its research schedule, without goals or preferences (view)",
        responses: { "200": ok("Bot status"), ...errors },
      },
    },
    "/v1/sidecars": { get: { summary: "Sidecar status (view)", responses: { "200": ok("Sidecars"), ...errors } } },
    "/v1/sidecars/{name}/logs": { get: { summary: "Last 500 log lines (view)", parameters: [{ name: "name", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Lines"), ...errors } } },
    "/v1/sidecars/{name}/restart": { post: { summary: "Restart (admin)", parameters: [{ name: "name", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Restarted"), ...errors } } },
    // OpenAI-shaped local video jobs (specs/local-video-endpoint.md).
    "/v1/videos": {
      get: { summary: "Local video jobs (view)", responses: { "200": ok("List of video objects"), ...errors } },
      post: { summary: "Create a video with a local video model (start; JSON or multipart/form-data)", responses: { "200": ok("The queued video object"), ...errors } },
    },
    "/v1/videos/{videoId}": {
      get: { summary: "A video job (view)", parameters: [{ name: "videoId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Video object"), ...errors } },
      delete: { summary: "Cancel and remove a video job (start)", parameters: [{ name: "videoId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Deleted"), ...errors } },
    },
    "/v1/videos/{videoId}/content": { get: { summary: "The finished MP4 (view)", parameters: [{ name: "videoId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "video/mp4" }, ...errors } } },
    "/v1/videos/{videoId}/cancel": { post: { summary: "Stop a queued or running video job (start)", parameters: [{ name: "videoId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Video object"), ...errors } } },
    "/v1/videos/{videoId}/retry": { post: { summary: "Retry a failed video job, keeping finished windows (start)", parameters: [{ name: "videoId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Video object"), ...errors } } },
    // Durable server workflow control endpoints (specs/server-workflows.md).
    "/v1/workflows/runs": {
      get: { summary: "List durable workflow runs in the server workspace (view)", responses: { "200": ok("Workflow runs"), ...errors } },
      post: { summary: "Start a durable workflow run with an idempotency key (start)", responses: { "201": ok("Workflow run"), ...errors } },
    },
    "/v1/workflows/runs/{id}": {
      get: { summary: "Read a durable workflow run and wait state (view)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Workflow run"), ...errors } },
    },
    "/v1/workflows/runs/{id}/resume": {
      post: { summary: "Resume a due sleeping workflow run (start)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Workflow run"), ...errors } },
    },
    "/v1/workflows/runs/{id}/cancel": {
      post: { summary: "Cancel an active durable workflow run (start)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Workflow run"), ...errors } },
    },
    "/v1/workflows/signals": {
      post: { summary: "Deliver or buffer a deduplicated workflow channel signal (start)", responses: { "200": ok("Accepted"), ...errors } },
    },
    "/v1/workflows/questions": {
      get: { summary: "List workflow runs waiting for a human answer (view)", responses: { "200": ok("Pending questions"), ...errors } },
    },
    "/v1/workflows/runs/{id}/questions/{questionId}/answer": {
      post: { summary: "Submit an answer to a workflow run's pending question (start)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, { name: "questionId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Workflow run"), ...errors } },
    },
    "/v1/workflows/hooks": {
      get: { summary: "List activated workflow webhooks in this workspace (view)", responses: { "200": ok("Hooks"), ...errors } },
    },
    "/v1/workflows/kv/{namespace}": {
      get: { summary: "List durable workflow KV entries in a namespace (view)", parameters: [{ name: "namespace", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("KV entries"), ...errors } },
    },
    "/v1/workflows/kv/{namespace}/{name}": {
      get: { summary: "Read one durable workflow KV value (view)", parameters: [{ name: "namespace", in: "path", required: true, schema: { type: "string" } }, { name: "name", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("KV entry"), ...errors } },
      put: { summary: "Set one durable workflow KV value (start)", parameters: [{ name: "namespace", in: "path", required: true, schema: { type: "string" } }, { name: "name", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Stored"), ...errors } },
      delete: { summary: "Delete one durable workflow KV value (start)", parameters: [{ name: "namespace", in: "path", required: true, schema: { type: "string" } }, { name: "name", in: "path", required: true, schema: { type: "string" } }], responses: { "200": ok("Deleted"), ...errors } },
    },
  },
} as const;
