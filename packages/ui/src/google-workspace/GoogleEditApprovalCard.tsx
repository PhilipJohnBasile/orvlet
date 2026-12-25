// Diff approval card for ApplyGoogleEdit (specs/google-workspace-in-place-edit.md, row 1657). It shows
// the proposal the Local Host holds (put into the call by the runtime before asking): the account,
// the file, and per change the location, the text before and the text after. Approve and Reject are
// the approval dialog's own options, so the decision answers exactly this call; the Host applies only
// when the digest and these changes still match its proposal.
import { FileTextIcon } from "lucide-react";
import { isPlainRecord } from "@/ToolCallBlocks/fileSummaryTypes.js";

export const APPLY_GOOGLE_EDIT_TOOL_NAME = "ApplyGoogleEdit";

const KIND_LABEL = { document: "Google Doc", spreadsheet: "Google Sheet", presentation: "Google Slides" } as const;
type Kind = keyof typeof KIND_LABEL;

export interface GoogleEditApproval {
  proposalDigest: string;
  kind: Kind;
  fileId: string;
  title: string;
  account: string;
  basedOn: string;
  diff: { location: string; before: string; after: string }[];
}

const MAX_SHOWN = 200;

/** The approval's proposal, or null when the call was not prepared by the runtime (nothing to approve). */
export function readGoogleEditApproval(toolName: string | null | undefined, input: unknown): GoogleEditApproval | null {
  if (toolName !== APPLY_GOOGLE_EDIT_TOOL_NAME || !isPlainRecord(input)) return null;
  const digest = input.proposalDigest;
  const proposal = input.proposal;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest) || !isPlainRecord(proposal)) return null;
  const { kind, fileId, title, account, basedOn, diff } = proposal;
  if (kind !== "document" && kind !== "spreadsheet" && kind !== "presentation") return null;
  if (typeof fileId !== "string" || typeof title !== "string" || typeof account !== "string" || typeof basedOn !== "string" || !Array.isArray(diff)) return null;
  const lines = diff.filter(
    (line): line is GoogleEditApproval["diff"][number] =>
      isPlainRecord(line) && typeof line.location === "string" && typeof line.before === "string" && typeof line.after === "string",
  );
  if (lines.length === 0 || lines.length !== diff.length) return null;
  return { proposalDigest: digest, kind, fileId, title, account, basedOn, diff: lines };
}

function DiffText({ text, tone }: { text: string; tone: "before" | "after" }) {
  return (
    <pre
      className={
        tone === "before"
          ? "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background px-2 py-1 font-mono text-ui-sm text-foreground-subtle line-through decoration-foreground-subtlest"
          : "max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-background px-2 py-1 font-mono text-ui-sm text-foreground"
      }
      data-google-edit-diff={tone}
    >
      {text === "" ? <span className="italic text-foreground-subtlest">(empty)</span> : text}
    </pre>
  );
}

export function GoogleEditApprovalCard({ approval }: { approval: GoogleEditApproval }) {
  const shown = approval.diff.slice(0, MAX_SHOWN);
  return (
    <div className="space-y-3" data-testid="google-edit-approval" data-proposal-digest={approval.proposalDigest}>
      <p className="text-ui-base font-medium leading-5 text-foreground">
        Change {approval.diff.length === 1 ? "1 item" : `${approval.diff.length} items`} in this {KIND_LABEL[approval.kind]}?
      </p>
      <div className="space-y-1 rounded-lg border border-border bg-card px-2.5 py-2 text-ui-sm text-foreground-subtle">
        <div className="flex min-w-0 items-center gap-2">
          <FileTextIcon className="size-4 shrink-0" />
          <span className="min-w-0 truncate text-ui-base text-foreground" data-testid="google-edit-approval-title">
            {approval.title || approval.fileId}
          </span>
        </div>
        <p>
          Google account: <span className="text-foreground" data-testid="google-edit-approval-account">{approval.account}</span>
        </p>
        <p>
          Based on revision <span className="font-mono">{approval.basedOn.slice(0, 24)}</span>; if the file changed since, Google refuses the edit and nothing is changed.
        </p>
        <p>
          Proposal <span className="font-mono" data-testid="google-edit-approval-digest">{approval.proposalDigest.slice(0, 12)}</span>
        </p>
      </div>
      <ol className="space-y-2" aria-label="Proposed changes">
        {shown.map((line, index) => (
          <li key={`${line.location}-${index}`} className="space-y-1" data-testid="google-edit-approval-item">
            <p className="text-ui-sm font-medium text-foreground" data-google-edit-location="true">
              {line.location}
            </p>
            <div className="grid gap-1 sm:grid-cols-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-ui-xs text-foreground-subtlest">Before</p>
                <DiffText text={line.before} tone="before" />
              </div>
              <div className="min-w-0 space-y-0.5">
                <p className="text-ui-xs text-foreground-subtlest">After</p>
                <DiffText text={line.after} tone="after" />
              </div>
            </div>
          </li>
        ))}
      </ol>
      {approval.diff.length > MAX_SHOWN ? (
        <p className="text-ui-sm text-foreground-subtle">
          {approval.diff.length - MAX_SHOWN} more changes are not shown here. Ask for a smaller selection to review every change.
        </p>
      ) : null}
      <p className="text-ui-sm text-foreground-subtle">
        Approve sends exactly these changes to Google once. Reject sends nothing. A newer proposal for this file makes this approval invalid.
      </p>
    </div>
  );
}
