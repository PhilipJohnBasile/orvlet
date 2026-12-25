// A search typed in the composer's `/` list that found nothing installed (row 2941): the Capabilities sheet opens on
// Plugins with that text already in its search box. Read once when the Plugins page mounts; nothing is stored.
let pending: string | null = null;

export function setPendingCapabilitySearch(query: string): void {
  pending = query.trim().slice(0, 120) || null;
}

export function takePendingCapabilitySearch(): string {
  const query = pending ?? "";
  pending = null;
  return query;
}
