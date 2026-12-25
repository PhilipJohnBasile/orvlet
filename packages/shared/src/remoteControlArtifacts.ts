// Shared artifacts for paired devices (specs/remote-control-shared-artifacts-row1364.md): the share
// the owner chooses in the artifact pane, what Main relays to the window that has the artifact's
// project open, and what the window answers. Runtime-validated on both sides of every boundary.
import { z } from "zod";
import { REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS, REMOTE_CONTROL_MAX_TITLE_CHARS, REMOTE_CONTROL_MAX_WORKSPACE_CHARS, remoteStartTargetProblem } from "./remoteControl.js";

export const REMOTE_ARTIFACT_MAX_SHARES = 50;
export const REMOTE_ARTIFACT_MAX_TEXT_BYTES = 256 * 1024;
export const REMOTE_ARTIFACT_MAX_SUGGESTION_CHARS = 12_000;
export const REMOTE_ARTIFACT_SUGGESTION_TIMEOUT_MS = 30 * 60_000;
export const REMOTE_ARTIFACT_MAX_SUGGESTIONS_PER_SHARE = 10;

export const remoteArtifactKindSchema = z.enum(["markdown", "mermaid", "html", "svg"]);
export type RemoteArtifactKind = z.infer<typeof remoteArtifactKindSchema>;
/** Only plain-text kinds take suggested changes; HTML and SVG are view only. */
export const REMOTE_ARTIFACT_SUGGEST_KINDS: readonly RemoteArtifactKind[] = ["markdown", "mermaid"];

export const remoteArtifactAccessSchema = z.enum(["view", "suggest"]);
export type RemoteArtifactAccess = z.infer<typeof remoteArtifactAccessSchema>;

const versionHashSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const idSchema = z.string().min(1).max(512);

/** Which artifact version a share names: the workspace key, the remote flag, the task and the artifact. */
export const remoteArtifactScopeSchema = z
  .object({
    workspace: z.string().min(1).max(REMOTE_CONTROL_MAX_WORKSPACE_CHARS),
    remote: z.boolean(),
    taskId: idSchema,
    artifactId: z.string().regex(/^[0-9a-f]{8,64}$/u),
    versionHash: versionHashSchema,
  })
  .strict();
export type RemoteArtifactScope = z.infer<typeof remoteArtifactScopeSchema>;

/** Renderer → Main: create or update the share of one artifact. */
export const remoteArtifactShareInputSchema = remoteArtifactScopeSchema
  .extend({
    title: z.string().trim().min(1).max(REMOTE_CONTROL_MAX_TITLE_CHARS),
    projectName: z.string().trim().min(1).max(REMOTE_CONTROL_MAX_TITLE_CHARS),
    kind: remoteArtifactKindSchema,
    access: remoteArtifactAccessSchema,
    deviceIds: z.array(z.string().min(1).max(64)).min(1).max(100),
  })
  .strict()
  .superRefine((value, context) => {
    const problem = remoteStartTargetProblem({ workspace: value.workspace, remote: value.remote });
    if (problem) context.addIssue({ code: z.ZodIssueCode.custom, path: ["workspace"], message: problem });
    if (value.access === "suggest" && !REMOTE_ARTIFACT_SUGGEST_KINDS.includes(value.kind)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["access"], message: "Only Markdown and Mermaid artifacts take suggested changes." });
    }
  });
export type RemoteArtifactShareInput = z.infer<typeof remoteArtifactShareInputSchema>;

/** What Settings and the artifact pane show of a share (no path, no device token). */
export interface RemoteArtifactShareView extends RemoteArtifactScope {
  id: string;
  title: string;
  projectName: string;
  kind: RemoteArtifactKind;
  access: RemoteArtifactAccess;
  deviceIds: string[];
  sharedAt: number;
  updatedAt: number;
}

/** Whether two scopes name the same artifact (the version aside). Pure. */
export function sameRemoteArtifact(
  left: Pick<RemoteArtifactScope, "workspace" | "remote" | "taskId" | "artifactId">,
  right: Pick<RemoteArtifactScope, "workspace" | "remote" | "taskId" | "artifactId">,
): boolean {
  return left.workspace === right.workspace && left.remote === right.remote && left.taskId === right.taskId && left.artifactId === right.artifactId;
}

/** Device → Main: a suggested change (validated before anything is relayed). */
export const remoteArtifactSuggestionRequestSchema = z
  .object({
    baseVersion: versionHashSchema,
    text: z.string().max(REMOTE_ARTIFACT_MAX_SUGGESTION_CHARS),
  })
  .strict();
export type RemoteArtifactSuggestionRequest = z.infer<typeof remoteArtifactSuggestionRequestSchema>;

/** Main → Renderer: read a shared version, or review a suggested change on the Mac. */
export const remoteControlArtifactRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read"), requestId: z.string().min(1).max(128), scope: remoteArtifactScopeSchema }).strict(),
  z
    .object({
      kind: z.literal("suggest"),
      requestId: z.string().min(1).max(128),
      scope: remoteArtifactScopeSchema,
      title: z.string().max(REMOTE_CONTROL_MAX_TITLE_CHARS),
      text: z.string().max(REMOTE_ARTIFACT_MAX_SUGGESTION_CHARS),
      device: z.object({ id: idSchema, name: z.string().max(REMOTE_CONTROL_MAX_DEVICE_NAME_CHARS) }).strict(),
    })
    .strict(),
]);
export type RemoteControlArtifactRequest = z.infer<typeof remoteControlArtifactRequestSchema>;

export const remoteArtifactOutcomeSchema = z.enum(["done", "applied", "discarded", "stale", "refused", "failed"]);
export type RemoteArtifactOutcome = z.infer<typeof remoteArtifactOutcomeSchema>;

/** Renderer → Main: the answer to a read or a reviewed suggestion. */
export const remoteControlArtifactResultSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    outcome: remoteArtifactOutcomeSchema,
    message: z.string().max(300).optional(),
    /** A read: the entry file's text of exactly the requested version. */
    text: z.string().max(REMOTE_ARTIFACT_MAX_TEXT_BYTES).optional(),
    /** An applied suggestion: the version the owner's Apply created. */
    versionHash: versionHashSchema.optional(),
  })
  .strict();
export type RemoteControlArtifactResult = z.infer<typeof remoteControlArtifactResultSchema>;

/** The kind of an artifact the device page can show, or null (images and other kinds are not shared). */
export function remoteArtifactKindOf(kind: string): RemoteArtifactKind | null {
  const parsed = remoteArtifactKindSchema.safeParse(kind);
  return parsed.success ? parsed.data : null;
}
