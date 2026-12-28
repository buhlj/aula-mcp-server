/**
 * Classify errors from the Aula API client.
 *
 * An explicit "your session is invalid" answer from Aula (HTTP 401/403 with an
 * AulaInvalidSessionError) means the PHPSESSID is dead; a new session is then
 * opened with the stored tokens. Everything else — no network yet after a
 * reboot, DNS failures, timeouts, Aula maintenance (5xx) — is transient.
 *
 * Only LoginRequiredError (Aula refused the refresh token) needs a new MitID
 * login.
 */
export function isSessionInvalidError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; httpStatus?: unknown };
  if (e.name !== 'AulaInvalidSessionError') return false;
  return e.httpStatus === 401 || e.httpStatus === 403;
}

export function isLoginRequiredError(err: unknown): boolean {
  return err instanceof Error && err.name === 'LoginRequiredError';
}

/** Message without the session id that the Aula client puts in its errors. */
export function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s*\[SessionId: [^\]]*\]/g, '');
}
