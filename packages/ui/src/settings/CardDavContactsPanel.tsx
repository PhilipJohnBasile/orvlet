// Settings → Connectors → Accounts, a CardDAV contact account's explicit VCF/CSV import and export
// (specs/carddav-contacts.md). Choosing a file only previews it: nothing is written until the user
// presses Import, and export is saved only where the native save panel is pointed. The Host owns
// the preview, the remote write and every failure; this panel shows its exact counts.
import { useState } from "react";
import {
  CONTACT_LIMITS,
  type AccountConnectorsCommand,
  type AccountConnectorsCommandResult,
  type ContactImportPreview,
  type ContactImportResult,
  type ContactFormat,
} from "@orvlet/shared/account-connectors";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";

function fileName(path: string): string {
  return path.split(/[\\/]/u).pop() ?? path;
}

function formatOf(path: string): ContactFormat | null {
  const lower = path.toLocaleLowerCase("en-US");
  if (lower.endsWith(".vcf")) return "vcf";
  if (lower.endsWith(".csv")) return "csv";
  return null;
}

export function CardDavContactsPanel({
  accountId,
  busy,
  run,
  report,
}: {
  accountId: string;
  busy: boolean;
  run: (command: AccountConnectorsCommand) => Promise<AccountConnectorsCommandResult | null>;
  report: (message: string | undefined, ok: boolean) => void;
}) {
  const platform = useOptionalPlatform();
  const { fileService } = useServices();
  const [preview, setPreview] = useState<ContactImportPreview | null>(null);
  const [result, setResult] = useState<ContactImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const chooseImport = async () => {
    setError(null);
    setResult(null);
    if (!platform?.selectFile) {
      setError("Importing needs the desktop app's file panel.");
      return;
    }
    setWorking(true);
    try {
      const path = await platform.selectFile();
      if (!path) return;
      const format = formatOf(path);
      if (!format) {
        setError("Choose a .vcf or .csv file.");
        return;
      }
      const content = await readLocalFileText(fileService, path, CONTACT_LIMITS.importFileBytes);
      const answer = await run({ type: "previewContactImport", accountId, format, content, fileName: fileName(path).slice(0, 260) });
      if (!answer?.ok || !answer.contactImport) {
        setPreview(null);
        setError(answer?.message ?? "The file could not be previewed. Nothing was written.");
        return;
      }
      setPreview(answer.contactImport);
      report(answer.contactImport.create + answer.contactImport.update === 0 ? "Nothing to import." : "Preview only. Nothing has been written yet.", true);
    } catch (readError) {
      setPreview(null);
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setWorking(false);
    }
  };

  const apply = async () => {
    if (!preview) return;
    setWorking(true);
    setError(null);
    try {
      const answer = await run({ type: "applyContactImport", accountId, importId: preview.importId, confirm: true });
      setPreview(null);
      if (answer?.ok && answer.contactImportResult) setResult(answer.contactImportResult);
      report(answer?.message ?? "The import finished.", Boolean(answer?.ok));
    } finally {
      setWorking(false);
    }
  };

  const exportFile = async (format: ContactFormat) => {
    setError(null);
    if (!platform?.saveFile) {
      setError("Exporting needs the desktop app's save panel.");
      return;
    }
    setWorking(true);
    try {
      const answer = await run({ type: "exportContacts", accountId, format });
      if (!answer?.ok || !answer.contactExport) {
        setError(answer?.message ?? "The contacts could not be read. Nothing was saved.");
        return;
      }
      const exported = answer.contactExport;
      const bytes = new TextEncoder().encode(exported.content);
      const saved = await platform.saveFile({
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        suggestedName: exported.fileName,
      });
      if (saved.canceled) return;
      report(saved.success ? `Saved ${saved.path ?? exported.fileName} (${exported.contacts} contacts).` : (saved.error ?? "The file was not saved."), saved.success);
    } finally {
      setWorking(false);
    }
  };

  const disabled = busy || working;
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid={`carddav-contacts-panel-${accountId}`}>
      <p className="text-ui-sm text-foreground-subtle">
        Contact files: choose a file to preview it, then confirm the remote write. Repeated imports of the same file update the same contacts. Cards and CSV cells are data only; formulas are never run.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="lg" variant="outline" disabled={disabled} data-testid={`carddav-contacts-import-${accountId}`} onClick={() => void chooseImport()}>
          Import VCF or CSV…
        </Button>
        <Button type="button" size="lg" variant="outline" disabled={disabled} data-testid={`carddav-contacts-export-vcf-${accountId}`} onClick={() => void exportFile("vcf")}>
          Export VCF…
        </Button>
        <Button type="button" size="lg" variant="outline" disabled={disabled} data-testid={`carddav-contacts-export-csv-${accountId}`} onClick={() => void exportFile("csv")}>
          Export CSV…
        </Button>
      </div>
      {error ? (
        <p className="text-ui-sm text-destructive" role="alert" data-testid={`carddav-contacts-error-${accountId}`}>
          {error}
        </p>
      ) : null}
      {preview ? (
        <div className="space-y-2 rounded border border-border p-3" data-testid={`carddav-contacts-preview-${accountId}`}>
          <p className="text-ui-base text-foreground">
            {preview.format.toUpperCase()} preview for "{preview.addressBook}"{preview.fileName ? ` from ${preview.fileName}` : ""}: {preview.create} new, {preview.update} changed, {preview.unchanged} unchanged.
          </p>
          {preview.samples.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground-subtle">
              {preview.samples.map((sample, index) => (
                <li key={`${sample.name}-${index}`}>
                  {sample.name} — {sample.action}
                  {sample.emails.length ? ` (${sample.emails.join(", ")})` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {preview.warnings.map((warning) => (
            <p key={warning} className="text-ui-sm text-foreground-subtle">
              {warning}
            </p>
          ))}
          <p className="text-ui-sm text-foreground-subtle">Nothing has been written. Import sends one request per new or changed contact; a contact changed on the server is left untouched.</p>
          <div className="flex justify-end gap-2">
            <Button type="button" size="lg" variant="outline" disabled={disabled} onClick={() => setPreview(null)}>
              Cancel
            </Button>
            <Button type="button" size="lg" disabled={disabled || preview.create + preview.update === 0} data-testid={`carddav-contacts-apply-${accountId}`} onClick={() => void apply()}>
              Import {preview.create + preview.update} contact(s)
            </Button>
          </div>
        </div>
      ) : null}
      {result ? (
        <p className="text-ui-sm text-foreground-subtle" role="status" data-testid={`carddav-contacts-result-${accountId}`}>
          Imported {result.created} new and {result.updated} changed; {result.unchanged} unchanged, {result.conflicts} conflict(s), {result.failed} failed.
          {result.messages.length ? ` ${result.messages.join(" ")}` : ""}
        </p>
      ) : null}
    </div>
  );
}
