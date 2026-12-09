/**
 * Classify errors from the Aula API client.
 *
 * Only an explicit "your session is invalid" answer from Aula (HTTP 401/403
 * with an AulaInvalidSessionError) means the stored PHPSESSID is dead and a new
 * MitID login is needed. Everything else — no network yet after a reboot,
 * DNS failures, timeouts, Aula maintenance (5xx) — is transient: the session
 * may still be fine, so we keep it and retry later.
 */
export function isSessionInvalidError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; httpStatus?: unknown };
  if (e.name !== 'AulaInvalidSessionError') return false;
  return e.httpStatus === 401 || e.httpStatus === 403;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
