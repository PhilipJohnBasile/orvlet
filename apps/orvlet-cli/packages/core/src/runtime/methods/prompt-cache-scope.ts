// The prompt cache scope of a session (specs/provider-neutral-models.md "Prompt cache keys" and
// "`/reset-cache`"): the session id at cache generation 0, `<session id>#<generation>` after.
export function promptCacheScopeFor(sessionId: string, generation: number | undefined): string {
  return generation && generation > 0 ? `${sessionId}#${generation}` : sessionId;
}
