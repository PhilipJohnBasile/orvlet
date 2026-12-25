/**
 * Add a paper (specs/model-lab-research-library.md): the one explicit fetch in the research library.
 * Submitting builds exactly one add request; rendering this card requests nothing.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { ResearchLibraryRequest, ResearchLibraryResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

type AddKind = "arxiv" | "url" | "file";

export function ResearchPaperAddCard({
  research,
  run,
  busy,
  selectFile,
  onAdded,
}: {
  research: (request: ResearchLibraryRequest) => Promise<ResearchLibraryResult>;
  run: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  selectFile: () => Promise<string | null>;
  onAdded: (alreadyPresent: boolean) => Promise<void>;
}) {
  const [addKind, setAddKind] = useState<AddKind>("arxiv");
  const [source, setSource] = useState("");
  const [filePath, setFilePath] = useState("");
  const [enteredTitle, setEnteredTitle] = useState("");
  const [enteredAuthors, setEnteredAuthors] = useState("");
  const [license, setLicense] = useState("");
  const [notes, setNotes] = useState("");

  const authorsList = () =>
    enteredAuthors
      .split(",")
      .map((author) => author.trim())
      .filter(Boolean);

  const submit = () =>
    run(async () => {
      let added: ResearchLibraryResult;
      if (addKind === "arxiv") {
        added = await research({
          op: "addPaperByArxiv",
          arxivId: source.trim(),
          ...(license.trim() ? { license: license.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        });
      } else if (addKind === "url") {
        const authors = authorsList();
        added = await research({
          op: "addPaperByUrl",
          url: source.trim(),
          ...(enteredTitle.trim() ? { title: enteredTitle.trim() } : {}),
          ...(authors.length ? { authors } : {}),
          ...(license.trim() ? { license: license.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        });
      } else {
        if (!filePath) throw new Error("Choose a PDF file first.");
        const authors = authorsList();
        added = await research({
          op: "addPaperFromFile",
          path: filePath,
          ...(enteredTitle.trim() ? { title: enteredTitle.trim() } : {}),
          ...(authors.length ? { authors } : {}),
          ...(license.trim() ? { license: license.trim() } : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        });
      }
      if (
        added.op === "addPaperByArxiv" ||
        added.op === "addPaperByUrl" ||
        added.op === "addPaperFromFile"
      ) {
        setSource("");
        setFilePath("");
        setEnteredTitle("");
        setEnteredAuthors("");
        setLicense("");
        setNotes("");
        await onAdded(added.alreadyPresent);
      }
    });

  return (
    <div className="space-y-2">
      <div className="text-ui-sm font-medium text-foreground">Add a paper</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Source
              <Select value={addKind} onValueChange={(value) => setAddKind(value as AddKind)}>
                <SelectTrigger aria-label="Paper source kind" className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="arxiv">arXiv ID</SelectItem>
                  <SelectItem value="url">URL (incl. Hugging Face papers)</SelectItem>
                  <SelectItem value="file">Local PDF</SelectItem>
                </SelectContent>
              </Select>
            </label>
            {addKind === "file" ? (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void selectFile().then((path) => {
                      if (path) setFilePath(path);
                    })
                  }
                >
                  Choose PDF…
                </Button>
                <span
                  className="max-w-64 truncate font-mono text-ui-xs text-foreground-subtle"
                  data-testid="papers-file-path"
                >
                  {filePath || "No file chosen"}
                </span>
              </div>
            ) : (
              <label className="flex min-w-64 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
                {addKind === "arxiv"
                  ? "arXiv ID (for example 1706.03762)"
                  : "Paper URL (https://…)"}
                <Input
                  value={source}
                  aria-label={addKind === "arxiv" ? "arXiv ID" : "Paper URL"}
                  onChange={(event) => setSource(event.target.value)}
                />
              </label>
            )}
          </div>
          {addKind !== "arxiv" ? (
            <div className="flex flex-wrap gap-2">
              <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
                Title as entered (optional; never guessed)
                <Input
                  value={enteredTitle}
                  aria-label="Paper title as entered"
                  onChange={(event) => setEnteredTitle(event.target.value)}
                />
              </label>
              <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
                Authors as entered, comma-separated (optional)
                <Input
                  value={enteredAuthors}
                  aria-label="Paper authors as entered"
                  onChange={(event) => setEnteredAuthors(event.target.value)}
                />
              </label>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              License / terms as entered (optional)
              <Input
                value={license}
                aria-label="Paper license as entered"
                onChange={(event) => setLicense(event.target.value)}
              />
            </label>
            <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Notes (optional)
              <Input
                value={notes}
                aria-label="Paper notes"
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busy || (addKind === "file" ? !filePath : !source.trim())}
              data-testid="papers-add"
              onClick={() => void submit()}
            >
              {addKind === "file" ? "Add from this file" : "Add and fetch"}
            </Button>
            {busy ? (
              <Loader2Icon
                className="size-4 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
            ) : null}
            <span className="text-ui-xs text-foreground-subtle">
              {addKind === "file"
                ? "Copies the file into the library; your original is untouched. No network request is made."
                : "Fetches this one paper now, through Orvlet's proxy settings. Nothing is fetched in the background."}
            </span>
          </div>
        </div>
      </SettingsGroupCard>
    </div>
  );
}
