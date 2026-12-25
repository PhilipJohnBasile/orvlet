import { useState } from "react";
import type { IKnowledgeService } from "@orvlet/services";
import type {
  KnowledgeEmbeddingView,
  KnowledgeSourceView,
  KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";

export function KnowledgeWatchEmbeddingControl({
  source,
  embedding,
  service,
  collectionId,
  workspace,
  busy,
  run,
}: {
  source: KnowledgeSourceView;
  embedding?: KnowledgeEmbeddingView;
  service: IKnowledgeService;
  collectionId: string;
  workspace: KnowledgeWorkspaceRef | null;
  busy: boolean;
  run: (operation: () => Promise<unknown>, failure: string) => Promise<void>;
}) {
  const [consent, setConsent] = useState<{
    identity: string;
    destination: string;
    model: string;
  } | null>(null);
  const authorized = Boolean(source.watchEmbeddingIdentity);
  const matches = authorized && source.watchEmbeddingIdentity === embedding?.identity;
  const change = (identity: string | null) =>
    service.setSourceWatch({
      workspace,
      id: collectionId,
      path: source.path,
      enabled: true,
      embeddingIdentity: identity,
    });
  return (
    <div className="space-y-1 text-ui-xs text-foreground-subtle">
      <div>
        {authorized
          ? matches
            ? "Automatic embeddings authorized for the current provider"
            : "Automatic embeddings paused: provider changed; review authorization"
          : "Keyword-only automatic refresh"}
      </div>
      <div className="flex flex-wrap gap-1">
        {!matches ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !embedding?.identity || Boolean(embedding.problem)}
            onClick={() => {
              if (embedding?.identity)
                setConsent({
                  identity: embedding.identity,
                  destination:
                    embedding.provider === "orvlet-engine"
                      ? "the local Orvlet Engine (may start the encoder)"
                      : (embedding.baseUrl ?? "the selected endpoint"),
                  model: embedding.model ?? "the selected model",
                });
            }}
          >
            {authorized ? "Review automatic embeddings…" : "Enable automatic embeddings…"}
          </Button>
        ) : null}
        {authorized ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void run(() => change(null), "Could not disable automatic embeddings")}
          >
            Disable automatic embeddings
          </Button>
        ) : null}
      </div>
      {!embedding?.configured ? (
        <div>Configure an embeddings provider above to authorize automatic embeddings.</div>
      ) : null}
      <AlertDialog
        open={Boolean(consent)}
        onOpenChange={(open) => {
          if (!open) setConsent(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Authorize automatic embeddings for this source?</AlertDialogTitle>
            <AlertDialogDescription>
              Changed passages from {source.path} will automatically be sent to{" "}
              {consent?.destination} using {consent?.model} while Orvlet is open. This can use
              compute or incur provider charges. Authorization applies only to this source and exact
              provider/model. Changing the provider requires new authorization. You can disable it
              here at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !consent}
              onClick={(event) => {
                event.preventDefault();
                if (consent)
                  void run(
                    () => change(consent.identity),
                    "Could not authorize automatic embeddings",
                  ).then(() => setConsent(null));
              }}
            >
              Authorize automatic embeddings
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
