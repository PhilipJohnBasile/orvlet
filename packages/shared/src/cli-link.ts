// Settings → About → Command line (specs/project-theme-cli.md): the `orvlet` command as a small launcher file in a
// folder on the user's PATH. Runtime-validated messages between the Settings page and Main.
import { z } from "zod";

/** The first lines of a launcher Orvlet wrote; only a file with this marker is ever removed. */
export const CLI_LINK_MARKER = "Orvlet command line link";
export const CLI_LINK_FILE_NAME = "orvlet";
export const CLI_LINK_MAX_FOLDERS = 32;

const folderSchema = z.string().min(2).max(4096).refine((value) => value.startsWith("/") && !value.includes("\0"), "must be an absolute folder");

export const cliLinkFolderSchema = z
  .object({
    folder: folderSchema,
    /** The folder is on the PATH of the app that is running (a terminal started later may differ). */
    onPath: z.boolean(),
    /** `none`: no `orvlet` there; `ours`: a launcher Orvlet wrote; `other`: some other file, never touched. */
    state: z.enum(["none", "ours", "other"]),
  })
  .strict();
export type CliLinkFolder = z.infer<typeof cliLinkFolderSchema>;

export const cliLinkStateSchema = z
  .object({
    /** Whether this installation can name the command to run. */
    available: z.boolean(),
    unavailableReason: z.string().max(500).optional(),
    folders: z.array(cliLinkFolderSchema).max(CLI_LINK_MAX_FOLDERS),
  })
  .strict();
export type CliLinkState = z.infer<typeof cliLinkStateSchema>;

export const cliLinkRequestSchema = z.object({ folder: folderSchema }).strict();
export type CliLinkRequest = z.infer<typeof cliLinkRequestSchema>;

export const cliLinkResultSchema = z
  .object({ ok: z.boolean(), message: z.string().max(500), state: cliLinkStateSchema })
  .strict();
export type CliLinkResult = z.infer<typeof cliLinkResultSchema>;
