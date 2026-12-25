// Git rules the Host applies to commands the agent runs (specs/git-agent-policy.md): the settings
// in Settings → Git become one small runtime preference that travels with the session runtime
// preferences. Pure: no I/O.
import { z } from "zod";
import { gitWorkflowSettingsSchema, type GitWorkflowSettings } from "./git-workflow-settings.js";

/** The default co-author trailer. `.invalid` is reserved (RFC 2606), so it never names a real mailbox. */
export const DEFAULT_AGENT_COMMIT_TRAILER = "Co-authored-by: Orvlet <noreply@orvlet.invalid>";
const DEFAULT_TRAILER_EMAIL = "noreply@orvlet.invalid";

/** Runtime preference sent to the agent with the session runtime preferences. */
export const gitAgentPolicySchema = z
  .object({
    allowForcePush: z.boolean(),
    /** The complete trailer line the managed hook adds; absent means no trailer. */
    commitTrailer: z
      .string()
      .max(300)
      // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
      .refine((value) => /^Co-authored-by: [^<>\u0000-\u001f\u007f]+<[^<>\s@]+@[^<>\s@]+>$/.test(value))
      .optional(),
  })
  .strict();
export type GitAgentPolicy = z.infer<typeof gitAgentPolicySchema>;

/** Default: the agent may not force-push and commits carry the default co-author trailer. */
export const DEFAULT_GIT_AGENT_POLICY: GitAgentPolicy = {
  allowForcePush: false,
  commitTrailer: DEFAULT_AGENT_COMMIT_TRAILER,
};

/** The trailer line for a custom label (`Name` or `Name <email>`). */
export function formatAgentCommitTrailer(label: string): string {
  const text = label.trim();
  const angle = text.indexOf("<");
  if (angle < 0) return `Co-authored-by: ${text} <${DEFAULT_TRAILER_EMAIL}>`;
  return `Co-authored-by: ${text.slice(0, angle).trim()} ${text.slice(angle)}`;
}

export function resolveGitAgentPolicy(settings: GitWorkflowSettings | undefined): GitAgentPolicy {
  const parsed = gitWorkflowSettingsSchema.safeParse(settings ?? {});
  const value = parsed.success ? parsed.data : {};
  const coAuthor = value.agentCommitCoAuthor;
  const commitTrailer =
    coAuthor?.mode === "off"
      ? undefined
      : coAuthor?.mode === "custom" && coAuthor.label
        ? formatAgentCommitTrailer(coAuthor.label)
        : DEFAULT_AGENT_COMMIT_TRAILER;
  return { allowForcePush: value.allowAgentForcePush === true, ...(commitTrailer ? { commitTrailer } : {}) };
}
