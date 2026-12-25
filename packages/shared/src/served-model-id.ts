/**
 * The model a server reported it served (specs/model-cost-and-budgets.md, "/session", "Served
 * model"). The agent stores the reported value only as a plain model file or name
 * (`normalizeServedModelId`), and the `/session` panel shows a stored value only when it is plain
 * (`isPlainServedModelId`), so a path, a home folder or a user name from an older or remote host
 * is never shown verbatim. Pure: no IO.
 */

export const MAX_SERVED_MODEL_ID_CHARS = 200;
/** Longer reported values are not examined at all. */
const MAX_SERVED_MODEL_INPUT_CHARS = 4096;

// Control (Cc: C0, DEL, C1), format (Cf: bidi overrides and isolates, zero-width characters, BOM),
// line/paragraph separators, and unassigned or private-use code points.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu;
const UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/u;
/** Folders whose direct children are users' home folders, named after the user. */
const HOME_ROOTS = new Set(["users", "home", "documents and settings", "profiles"]);
/** A Hugging Face style repository ID: `owner/name`, both plain. */
const REPOSITORY_ID = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.:+-]*$/u;
/**
 * An Orvlet Engine logical library ID: `library/<source>/<model>` or nested
 * `library/<source>/<subdir>/<model>` using plain forward-slash segments only.
 */
const LIBRARY_MODEL_ID = /^library\/[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.:+-]*)+$/u;
/** A segment that names a home folder or a variable rather than a model. */
const HOME_TOKEN = /^(?:~.*|\$.*|%[^%]*%.*|\.{1,2})$/u;

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * The reported model as it is stored, or undefined when nothing plain is left. Format, control and
 * separator characters are removed and the value trimmed; a `file:` URL, an absolute, relative or
 * home-relative path (`/`, `../`, `Users/<name>/`, `~user/`, `$HOME/`, `%USERPROFILE%\`, `C:\`,
 * UNC) is reduced to its last segment, and dropped when that segment is a folder (the path ended
 * with a separator), a home folder (`/Users/<name>`), a variable or `~user`. An `owner/name`
 * repository ID keeps its slash. Empty values and values over 200 characters are dropped.
 */
export function normalizeServedModelId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_SERVED_MODEL_INPUT_CHARS) return undefined;
  let id = value.replace(UNSAFE_CHARS, "").trim();
  let decoded = false;
  if (/^file:/iu.test(id)) {
    id = id.replace(/^file:(?:\/\/[^/\\]*)?/iu, "");
    decoded = true;
  }
  if (/[\\/]/u.test(id) && (decoded || !isLogicalModelId(id))) {
    if (/[\\/]\s*$/u.test(id)) return undefined; // a folder, not a model file
    const segments = id.split(/[\\/]/u).map((segment) => segment.trim()).filter(Boolean);
    const withoutDrive = /^[A-Za-z]:$/u.test(segments[0] ?? "") ? segments.slice(1) : segments;
    const meaningful = withoutDrive.filter((segment) => segment !== "." && segment !== "..");
    // `/Users/<name>`, `home/<name>`, `C:\Users\<name>`: the last segment is a user name.
    if (meaningful.length === 2 && HOME_ROOTS.has(meaningful[0]!.toLowerCase())) return undefined;
    id = segments.at(-1) ?? "";
    if (decoded) id = safeDecode(id).replace(UNSAFE_CHARS, "");
    id = id.trim();
  }
  if (HOME_TOKEN.test(id) || (/[\\/]/u.test(id) && !isLogicalModelId(id))) return undefined;
  return id.length > 0 && id.length <= MAX_SERVED_MODEL_ID_CHARS ? id : undefined;
}

function isLogicalModelId(id: string): boolean {
  if (LIBRARY_MODEL_ID.test(id)) {
    const segments = id.split("/");
    return segments.every((segment) => !HOME_ROOTS.has(segment.toLowerCase()));
  }
  if (!REPOSITORY_ID.test(id)) return false;
  const owner = id.slice(0, id.indexOf("/")).toLowerCase();
  return !HOME_ROOTS.has(owner);
}

/**
 * Whether a stored served-model value can be shown as it is: exactly what `normalizeServedModelId`
 * keeps. Anything else (a path from an older or remote host, a home folder, hidden characters) is
 * shown as an unknown model.
 */
export function isPlainServedModelId(value: unknown): value is string {
  return typeof value === "string" && !UNSAFE_CHAR.test(value) && normalizeServedModelId(value) === value;
}
