// "Import links…" for a knowledge collection (row 2380, specs/knowledge-link-import.md): paste links, the Local Host fetches each
// one (web pages, PDFs and supported files) and the dialog shows what happened to every link. Nothing runs until Import is clicked.
import { useState } from "react";
import type { IKnowledgeService, LinkImportResult } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";
import { LINK_IMPORT_UI_MAX_URLS, linkImportSummary, linkResultText, parseLinkList } from "./knowledgeLinkImportModel.js";

export function KnowledgeLinkImportDialog({
  open,
  onOpenChange,
  collectionId,
  collectionName,
  service,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionId: string;
  collectionName: string;
  service: IKnowledgeService;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<LinkImportResult[] | null>(null);
  const links = parseLinkList(text);
  const tooMany = links.length > LINK_IMPORT_UI_MAX_URLS;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setResults((await service.importLinks({ id: collectionId, urls: links })).results);
    } catch (importError) {
      setError(errorText(importError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent data-testid="knowledge-link-import-dialog" className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Import links into {collectionName}</DialogTitle>
          <DialogDescription>
            Web pages are saved as text; PDFs and supported files (txt, md, csv, json, docx, xlsx, pptx) are saved as the file itself.
            Each link is fetched only now, without cookies, and links to this Mac or your local network are refused.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={text}
          rows={6}
          placeholder={"https://example.com/page\nhttps://example.com/report.pdf"}
          aria-label="Links to import, one per line"
          data-testid="knowledge-link-import-input"
          className="font-mono"
          onChange={(event) => setText(event.currentTarget.value)}
        />
        {tooMany ? <p className="text-ui-sm text-warning">Import at most {LINK_IMPORT_UI_MAX_URLS} links at a time.</p> : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        {results ? (
          <div className="space-y-1" data-testid="knowledge-link-import-results">
            <p className="text-ui-sm font-medium text-foreground" data-testid="knowledge-link-import-summary">
              {linkImportSummary(results)}
            </p>
            <ul className="max-h-48 space-y-1 overflow-auto">
              {results.map((result) => (
                <li key={result.url} data-testid="knowledge-link-import-result" data-status={result.status} className="text-ui-sm">
                  <span className="block truncate font-mono text-foreground">{result.url}</span>
                  <span className={result.status === "saved" ? "text-foreground-subtle" : "text-destructive"}>{linkResultText(result)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button type="button" disabled={busy || links.length === 0 || tooMany} data-testid="knowledge-link-import-run" onClick={() => void run()}>
            {busy ? "Importing…" : `Import ${links.length > 0 ? links.length : ""} ${links.length === 1 ? "link" : "links"}`.replace("  ", " ")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
