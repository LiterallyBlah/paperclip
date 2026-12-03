import { hashKey, type QueryClient } from "@tanstack/react-query";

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
 * Query hashes whose last fetch was denied (401/403/404), per query cache.
 * Recorded from cache events, so a denial counts wherever the read happened
 * (a mounted card, or a closure check with the card unmounted). Only a
 * successful fetch for that key clears it: a manual cache write such as
 * `setQueryData` with one resolved interaction is not a full authorised read
 * and keeps the rest of the denied copy hidden.
 */
const deniedByCache = new WeakMap<object, Set<string>>();

/** Start recording access denials for this client's queries. Idempotent. */
export function trackAccessDenials(queryClient: QueryClient): Set<string> {
  const cache = queryClient.getQueryCache();
  let denied = deniedByCache.get(cache);
  if (denied) return denied;
  const set = new Set<string>();
  denied = set;
  deniedByCache.set(cache, set);
  cache.subscribe((event) => {
    if (event.type !== "updated") return;
    const { action } = event;
    if ((action.type === "error" || action.type === "failed") && isAccessUnavailableError(action.error)) {
      set.add(event.query.queryHash);
    } else if (action.type === "success" && !action.manual) {
      set.delete(event.query.queryHash);
    }
  });
  return set;
}

/**
 * Whether a query's cached copy must stay hidden: its latest error is a
 * denial, or a denial was recorded for the key and no fetch has succeeded
 * since (a later transient failure or a partial cache write does not lift it).
 */
export function isCachedCopyDenied(queryClient: QueryClient, queryKey: readonly unknown[], error: unknown): boolean {
  if (isAccessUnavailableError(error)) return true;
  return trackAccessDenials(queryClient).has(hashKey(queryKey));
}
