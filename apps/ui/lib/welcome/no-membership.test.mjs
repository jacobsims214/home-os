// Run: npm test (node --test strips the TypeScript types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../api.ts";
import { isNoMembershipError, NO_MEMBERSHIP_MESSAGE } from "./no-membership.ts";

/** The Go API's real 403 body (auth.WriteVerifyError, ErrNoMembership). */
const noMembership = () =>
  new ApiError(403, "API 403: Forbidden", {
    error: { code: "FORBIDDEN", message: `authenticated, but this account is ${NO_MEMBERSHIP_MESSAGE}` },
  });

test("the API's ErrNoMembership 403 is an answer: zero households (#6023)", () => {
  // Measured against a migrated DB: GET /me/households answers this, not [].
  assert.equal(isNoMembershipError(noMembership()), true);
});

test("the message alone identifies it (code optional)", () => {
  const bare = new ApiError(403, "API 403", { error: { message: `this account is ${NO_MEMBERSHIP_MESSAGE}` } });
  assert.equal(isNoMembershipError(bare), true);
});

test("every other 403 stays unknown — a refusal is not 'no family' (#5409)", () => {
  const cases = [
    // The other FORBIDDEN this middleware emits: X-Household-ID names a
    // family the caller is not in. Retrying cannot help and it is not a newcomer.
    new ApiError(403, "API 403", {
      error: { code: "FORBIDDEN", message: "this account is not a member of the requested household" },
    }),
    new ApiError(403, "API 403", { error: { code: "FORBIDDEN", message: "this account has been deactivated" } }),
    // A role refusal from any handler.
    new ApiError(403, "API 403", { error: { code: "FORBIDDEN", message: "forbidden" } }),
    // A 403 with no body at all (a proxy, a bug): never a guess.
    new ApiError(403, "API 403"),
    new ApiError(403, "API 403", {}),
    new ApiError(403, "API 403", { error: {} }),
  ];
  for (const error of cases) {
    assert.equal(isNoMembershipError(error), false, JSON.stringify(error.body));
  }
});

test("only a 403: a gone session or an offline device tells us nothing", () => {
  const message = `authenticated, but this account is ${NO_MEMBERSHIP_MESSAGE}`;
  // 401 means the session is gone (lib/api.ts sends the browser to /login).
  assert.equal(isNoMembershipError(new ApiError(401, "API 401", { error: { code: "FORBIDDEN", message } })), false);
  // 503 AUTH_UNAVAILABLE: Dex is down. Transient, retried, unknown.
  assert.equal(isNoMembershipError(new ApiError(503, "API 503", { error: { code: "FORBIDDEN", message } })), false);
  // Offline: status 0, the device never asked.
  assert.equal(
    isNoMembershipError(new ApiError(0, "offline", { error: { code: "OFFLINE" } }, true)),
    false,
  );
});

test("not an ApiError at all (a TypeError from a bug) is never a newcomer", () => {
  assert.equal(isNoMembershipError(new TypeError("boom")), false);
  assert.equal(isNoMembershipError(null), false);
  assert.equal(isNoMembershipError(undefined), false);
  assert.equal(isNoMembershipError("not a member of any household"), false);
});
