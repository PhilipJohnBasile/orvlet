/** Decode one Git path scalar without changing legal filesystem whitespace. */
export function decodeGitPathOutput(stdout: string, allowEmpty = false): string {
  if (!stdout.endsWith("\n") || stdout.includes("\0"))
    throw new Error("Git returned an incomplete repository path.");
  const value = stdout.slice(0, -1);
  if (!allowEmpty && !value) throw new Error("Git returned an empty repository path.");
  return value;
}
