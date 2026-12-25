// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Evaluations → Tool protocol & schema-drift check (specs/tool-protocol-eval.md).
import { useState } from "react";
import type { IEvaluationService } from "@orvlet/services";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { ToolProtocolEvalCard } from "@/models/ToolProtocolEvalCard.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export function EvaluationToolProtocolSubsection({
  service,
  defaultModel,
}: {
  service: IEvaluationService;
  defaultModel?: string;
}) {
  const [endpoint, setEndpoint] = useState("http://127.0.0.1:8080/v1");
  const [modelId, setModelId] = useState(defaultModel ?? "");

  return (
    <SettingsSubsection
      title="Tool protocol & schema-drift check"
      description="Run the 24-turn offline deterministic mock-tool benchmark against any local OpenAI-compatible server."
    >
      <div className="space-y-3 px-4 py-3" data-testid="evaluation-tool-protocol-section">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="eval-tool-protocol-endpoint">Local OpenAI-compatible endpoint</Label>
            <Input
              id="eval-tool-protocol-endpoint"
              aria-label="Local OpenAI-compatible endpoint"
              className="font-mono"
              value={endpoint}
              placeholder="http://127.0.0.1:8080/v1"
              data-testid="eval-tool-protocol-endpoint"
              onChange={(event) => setEndpoint(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="eval-tool-protocol-model">Model ID</Label>
            <Input
              id="eval-tool-protocol-model"
              aria-label="Tool protocol model ID"
              className="font-mono"
              value={modelId}
              placeholder="e.g. Qwen3-8B-4bit"
              data-testid="eval-tool-protocol-model"
              onChange={(event) => setModelId(event.target.value)}
            />
          </div>
        </div>
        <ToolProtocolEvalCard
          modelId={modelId.trim() || "local-model"}
          endpoint={endpoint.trim() || "http://127.0.0.1:8080/v1"}
          {...(service.runToolProtocolBenchmark && modelId.trim()
            ? {
                onRunBenchmark: (input) => service.runToolProtocolBenchmark!(input),
              }
            : {})}
        />
      </div>
    </SettingsSubsection>
  );
}
