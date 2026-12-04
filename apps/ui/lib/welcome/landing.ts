/**
 * Where a signed-in person belongs: the app's "home" answer (#6023).
 *
 * The defect this exists for: nothing sent a zero-household user to /welcome.
 * The wizard worked, the membership gate worked, and `GET /api/v1/me/households`
 * answered — but every signed-in landing page (`/auth/complete`'s hand-off,
 * `/`, and the dashboard shell) sent the person to Today regardless, so the one
 * screen built for "you have no family yet" was reachable only by typing it.
 *
 * The decision is NOT re-derived here. It is `welcomeState()` from
 * `lib/welcome/membership.ts`, which already encodes the rule this app learned
 * the hard way (#5409): only an ANSWERED, EMPTY household list means "no
 * family". A read that failed — a 401/503 race, an offline device, or the API's
 * 403 for an account with no membership — is `unknown`, and `unknown` is never
 * read as "no family" (the #5409 bug) and never bounced to /login either.
 *
 * Membership comes from the one household source, `GET /api/v1/me/households`
 * (via `useMyHouseholds`, i.e. `/bff/me/households`), and NEVER from the
 * `home-os-household` cookie: the auth callback clears that cookie on every
 * sign-in (#4574), so right after logging in it is exactly the value that is
 * unknown — the #5307 race. Nothing in this module reads a cookie.
 *
 * Pure and dependency-free so `node --test` can load it directly (the way
 * `membership.test.mjs` and `nav-config.test.mjs` do).
 */

// Relative with the extension so `node --test` can load this file directly
// (the same reason lib/api.ts and lib/auth/return-path.ts do it).
import { welcomeState, type WelcomeState } from "./membership.ts";

/** The slice of the household query this decision needs. */
export interface HouseholdRead {
  /** The query is still fetching its first answer. */
  isLoading: boolean;
  /** The query failed (after its session-read retry). */
  isError: boolean;
  /** How many families the caller belongs to, or null when the payload is not a list. */
  families: number | null;
}

/** The two places a signed-in person can belong. */
export const WELCOME_PATH = "/welcome";
export const TODAY_PATH = "/dashboard";

/**
 * Where the shell should send a signed-in person, or null while it is not known
 * yet.
 *
 * null is a real answer and the caller must honour it: while the household list
 * is in flight, neither destination is right. Sending a member to /welcome a
 * frame later (or a newcomer to Today) would be the same defect wearing a
 * different hat.
 */
export function landingPath(read: HouseholdRead): string | null {
  const state: WelcomeState = welcomeState(read);
  if (state === "checking") return null;
  return state === "newcomer" ? WELCOME_PATH : TODAY_PATH;
}

/**
 * Whether the dashboard shell must hand this person to /welcome instead of
 * drawing Today.
 *
 * Only an answered, empty list says yes. Everything else — a member, a read
 * that failed, a payload that is not a list, a read still in flight — says no,
 * so the shell draws the page the person asked for. "We don't know" is handled
 * by /welcome itself (it says so and offers the wizard explicitly), never by
 * guessing here.
 */
export function mustOnboard(read: HouseholdRead): boolean {
  return welcomeState(read) === "newcomer";
}
