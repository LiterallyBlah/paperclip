/**
 * A definitive "you can no longer see this" answer from the API (signed out,
 * forbidden, or hidden as not found). Unlike a network or server failure, the
 * cached copy must not stay on screen after one of these.
 */
export function isAccessUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return [401, 403, 404].includes(Number((error as { status: unknown }).status));
}
