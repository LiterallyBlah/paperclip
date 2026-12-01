/**
 * A definitive "you can no longer see this" answer from the API (signed out,
 * forbidden, or hidden as not found). Unlike a network or server failure, the
 * cached copy must not stay on screen after one of these.
 */
export function isAccessUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return [401, 403, 404].includes(Number((error as { status: unknown }).status));
}

/**
 * Query key (JSON) -> `dataUpdatedAt` of the cached copy at the time access was
 * denied. Module-level so a denial also outlives a remount of the card.
 */
const deniedCopies = new Map<string, number>();

/**
 * Whether a query's cached copy must stay hidden. A definitive denial hides
 * it, and it stays hidden through any later failure (a transient error
 * replaces the 401/403/404 as the query's latest `error`) until an authorised
 * read succeeds and so moves `dataUpdatedAt` past the denied copy.
 */
export function isCachedCopyDenied(
  queryKey: readonly unknown[],
  query: { error: unknown; dataUpdatedAt: number },
): boolean {
  const key = JSON.stringify(queryKey);
  if (isAccessUnavailableError(query.error)) {
    deniedCopies.set(key, query.dataUpdatedAt);
    return true;
  }
  const deniedAt = deniedCopies.get(key);
  if (deniedAt === undefined) return false;
  if (query.dataUpdatedAt > deniedAt) {
    deniedCopies.delete(key);
    return false;
  }
  return true;
}
