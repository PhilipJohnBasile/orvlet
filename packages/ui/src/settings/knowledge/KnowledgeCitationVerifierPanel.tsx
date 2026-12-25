// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic offline page/slide citation verifier inside KnowledgeChunkInspector
// (specs/hybrid-document-rag.md, ledger row #3278).
import { useState } from "react";
import type { VerifiedCitationResult } from "@orvlet/shared/knowledge-rag-mcp";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { CitationVerificationList } from "@/knowledge/CitationVerificationBadge.js";

export function KnowledgeCitationVerifierPanel({
  service,
  collectionId,
}: {
  service: IKnowledgeService;
  collectionId: string;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<{ indexed: boolean; results: VerifiedCitationResult[] } | null>(null);

  const handleVerify = async () => {
    if (!service.verifyCitations || !text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await service.verifyCitations({ collectionId, text });
      setChecked(outcome);
    } catch (verifyError) {
      setError(verifyError instanceof Error ? verifyError.message : String(verifyError));
      setChecked(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="knowledge-citation-verifier">
      <p className="text-ui-sm text-foreground-subtle">
        Paste an answer containing PDF page or slide citations (for example,{" "}
        <code className="font-mono text-ui-xs">report.pdf, page 3: &quot;quoted passage&quot;</code>) to verify
        each claim deterministically against this collection&apos;s indexed chunks. No model or network is used.
      </p>
      <Textarea
        aria-label="Text with page or slide citations to verify"
        placeholder='Paste cited answer text, e.g. `handbook.pdf`, page 4: "All local indexes stay on disk"'
        rows={4}
        value={text}
        disabled={busy}
        data-testid="knowledge-citation-verifier-input"
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || !text.trim() || !service.verifyCitations}
          data-testid="knowledge-citation-verifier-run"
          onClick={() => void handleVerify()}
        >
          {busy ? "Verifying…" : "Verify citations"}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="knowledge-citation-verifier-error">
          {error}
        </p>
      ) : null}
      {checked ? (
        !checked.indexed ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="knowledge-citation-verifier-unindexed">
            This collection has no completed index yet. Reindex the collection first.
          </p>
        ) : checked.results.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="knowledge-citation-verifier-none">
            No PDF page or slide citation claims were found in that text.
          </p>
        ) : (
          <CitationVerificationList results={checked.results} />
        )
      ) : null}
    </div>
  );
}
