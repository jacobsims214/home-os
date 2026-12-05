/**
 * What a household-list read really told us, including the ONE failure that is
 * an answer (#6023).
 *
 * THE TRAP THIS EXISTS FOR. `GET /api/v1/me/households` does not answer an
 * empty list to an account with no household — it answers **403**
 * `FORBIDDEN` / "authenticated, but this account is not a member of any
 * household". That is `PGMemberResolver.Resolve` returning `ErrNoMembership`
 * (apps/api/internal/auth/resolve.go), which `auth.WriteVerifyError` maps to
 * 403, on a route mounted inside RequireAuth (apps/api/cmd/api/routes.go). The
 * request never reaches `ListMine`, so no `{"data": []}` is ever sent.
 *
 * Measured, not assumed: against a migrated database, a users row with no
 * membership plus a valid token got
 *   STATUS=403 BODY={"error":{"code":"FORBIDDEN","message":"authenticated, but
 *   this account is not a member of any household"}}
 *
 * Why it matters: `welcomeState()` reads a failed read as `unknown`, and
 * `unknown` must never mean "no family" (#5409). Left untranslated, a genuine
 * newcomer's list "fails" forever, so /welcome tells them "we can't tell which
 * family you're in" and can never offer the wizard — the exact population this
 * screen exists for. The e2e stub answers `{"data": []}`, which is why nothing
 * caught it.
 *
 * So this is NOT a retry and NOT an exception to the "unknown is not empty"
 * rule. It is a translation of one precise, documented answer:
 *
 *   403 + "not a member of any household"  →  the account has ZERO households
 *                                              (an answered, empty list)
 *   anything else (401, 503, offline, 500, deactivated, a
 *   different 403)                          →  still unknown; no guess
 *
 * Everything else must keep failing loudly: a 403 for a household the caller
 * isn't in, or a deactivated account, is not "start a new family".
 *
 * Pure and dependency-free so `node --test` can load it directly.
 */

import { ApiError } from "../api.ts";

/** The Go API's message for ErrNoMembership, verbatim (auth/handler.go). */
export const NO_MEMBERSHIP_MESSAGE = "not a member of any household";

/** The code on the same error body. */
export const FORBIDDEN_CODE = "FORBIDDEN";

/**
 * True only for "this verified account belongs to no household". A 403 that
 * says anything else (a household the caller is not in, a deactivated user) is
 * a different fact and must not be read as "no family".
 */
export function isNoMembershipError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  // A 403, never a 401: 401 means the session is gone (lib/api.ts already sends
  // the browser to /login for one), and "no membership" is about a SESSION THAT
  // EXISTS. Offline (status 0) can never match anyway, but be explicit: a
  // device with no network has told us nothing.
  if (error.status !== 403 || error.offline) return false;

  const body = error.body as
    | { error?: { code?: unknown; message?: unknown } }
    | undefined;
  const detail = body?.error;
  if (!detail) return false;

  // The message is the precise part: FORBIDDEN alone is used for several
  // different refusals (a requested household, a deactivated account).
  if (typeof detail.message !== "string" || !detail.message.includes(NO_MEMBERSHIP_MESSAGE)) {
    return false;
  }
  // The code pins it to the auth mapping (not some handler that echoed text).
  return typeof detail.code !== "string" || detail.code === FORBIDDEN_CODE;
}
