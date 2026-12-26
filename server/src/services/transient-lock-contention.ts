export const TRANSIENT_LOCK_CONTENTION_CODES: ReadonlySet<string> = new Set(["55P03", "40P01", "40001"]);

export function postgresErrorCode(error: unknown): string | null {
  for (let value = error, depth = 0; value && typeof value === "object" && depth < 4; depth += 1) {
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    value = (value as { cause?: unknown }).cause;
  }
  return null;
}

export function isTransientLockContention(error: unknown): boolean {
  const code = postgresErrorCode(error);
  return code !== null && TRANSIENT_LOCK_CONTENTION_CODES.has(code);
}

export async function retryTransientLockContention<T>(
  write: () => Promise<T>,
  attempts = 5,
  isRetryable: (error: unknown) => boolean = isTransientLockContention,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
}

/** One try plus two retries. Each try can wait out the pool's lock timeout. */
export const RUN_SETUP_LOCK_ATTEMPTS = 3;

/** Run-setup write that lost a row-lock wait (55P03) to a slow transaction.
 * Pass one whole transaction or autocommit statement: PostgreSQL has rolled it
 * back, so repeating it re-reads current state. Never pass a statement inside
 * an open transaction, or work after a provider may have started; `mayRepeat`
 * turns false once a callback inside the transaction has handed work over.
 * Serialization failures and deadlocks keep their own bounded retries. */
export function retryRunSetupLockTimeout<T>(write: () => Promise<T>, mayRepeat: () => boolean = () => true): Promise<T> {
  return retryTransientLockContention(write, RUN_SETUP_LOCK_ATTEMPTS,
    error => postgresErrorCode(error) === "55P03" && mayRepeat());
}
