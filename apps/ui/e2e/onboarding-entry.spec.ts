import { test, expect, seedHouseholds, SESSION_COOKIE } from "./fixtures";
import type { Page } from "@playwright/test";

/**
 * #6023 — a person with NO family is taken to /welcome without typing it.
 *
 * WHAT WAS WRONG. The wizard worked, `lib/welcome/membership.ts` worked, and the
 * app had a household source. Nothing NAVIGATED anybody to /welcome, so the one
 * screen built for "you have no family yet" existed only at the end of a typed
 * URL (confirmed by the owner on 2026-12-04 after his household was deleted in
 * #4545).
 *
 * WHAT THIS PINS, from the entry points a signed-in person actually uses:
 *  1. `/` (the app's root) sends a familyless session to /welcome. Before the
 *     fix `/` answered `redirect("/login")` to EVERYONE, so a signed-in person
 *     opening the root was thrown into a second Dex sign-in.
 *  2. `/dashboard` and a deep link into Today do the same, through the shell's
 *     gate — which is where the post-login hand-off, a bookmark and a stale
 *     notification link all land.
 *  3. A session WITH a family is untouched: both entry points draw Today, and
 *     the wizard is never shown.
 *  4. A failed household read is NOT a newcomer: the app draws Today rather
 *     than guessing "no family" (#5409).
 *
 * THE 403 CASE IS THE IMPORTANT ONE. The real Go API does not answer `[]` to an
 * account with no household — it answers 403 `FORBIDDEN` / "authenticated, but
 * this account is not a member of any household" (ErrNoMembership; the route is
 * inside RequireAuth). The stub answers `[]`, so a spec that only seeds an empty
 * list proves the happy path of a payload the product never actually sends.
 * `useMyHouseholds` translates exactly that 403 into `{data: []}`
 * (lib/welcome/no-membership.ts), and the "403" tests below drive the REAL
 * payload through the UI to prove the translation, not just the stub's shape.
 */

const PHONE = { width: 390, height: 844 };

/** The one body the API sends for an account with no household (measured). */
const NO_MEMBERSHIP = {
  error: {
    code: "FORBIDDEN",
    message: "authenticated, but this account is not a member of any household",
  },
};

/** The stub-side session id of this browser's sign-in. */
async function sessionId(page: Page): Promise<string> {
  const token = (await page.context().cookies()).find((c) => c.name === SESSION_COOKIE)?.value ?? "";
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).sid as string;
}

/** Makes this session an account with no family yet, the stub's way. */
async function seedNoFamily(page: Page, request: Parameters<typeof seedHouseholds>[0]): Promise<void> {
  await seedHouseholds(request, await sessionId(page), []);
}

/** Gives this session a family, the state an established member is in. */
async function seedOneFamily(page: Page, request: Parameters<typeof seedHouseholds>[0]): Promise<void> {
  await seedHouseholds(request, await sessionId(page), [
    { id: "0b9d4f1e-6a3c-4b8e-9f52-1c7d2a5e8b10", name: "Sims family", role: "owner", timezone: "America/Chicago" },
  ]);
}

/** The wizard's first screen: what only a familyless session can see. */
async function expectWizard(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name: /Welcome to Home OS/i })).toBeVisible({
    timeout: 30_000,
  });
  expect(new URL(page.url()).pathname).toBe("/welcome");
}

/** Today, drawn in the shell — the member's landing. */
async function expectToday(page: Page): Promise<void> {
  await expect(page.locator("header").getByRole("heading", { level: 1, name: "Today" })).toBeVisible({
    timeout: 30_000,
  });
  expect(new URL(page.url()).pathname).toBe("/dashboard");
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(PHONE);
});

// ── the real API's answer: 403, not [] ───────────────────────

test("no family (API 403 'not a member of any household'): / lands on /welcome", async ({
  loggedInPage: page,
}) => {
  // The payload the product actually sends. No stub seeding: this is what a
  // real zero-household account gets from GET /me/households.
  await page.route("**/bff/me/households", (route) =>
    route.fulfill({ status: 403, json: NO_MEMBERSHIP }),
  );

  await page.goto("/");
  await expectWizard(page);
  // And the app's root is no longer a detour into a second sign-in.
  expect(new URL(page.url()).pathname).not.toBe("/login");
  await page.screenshot({ path: "e2e/.results/6023-root-newcomer.png", fullPage: false });
});

test("no family (API 403): /dashboard lands on /welcome", async ({ loggedInPage: page }) => {
  await page.route("**/bff/me/households", (route) =>
    route.fulfill({ status: 403, json: NO_MEMBERSHIP }),
  );

  await page.goto("/dashboard");
  await expectWizard(page);
  await page.screenshot({ path: "e2e/.results/6023-dashboard-newcomer.png", fullPage: false });
});

test("no family (API 403): a deep link into Today lands on /welcome", async ({ loggedInPage: page }) => {
  await page.route("**/bff/me/households", (route) =>
    route.fulfill({ status: 403, json: NO_MEMBERSHIP }),
  );

  // Where the post-login hand-off, a bookmark and a stale notification link go.
  await page.goto("/dashboard/bills");
  await expectWizard(page);
});

// ── the stub's `[]`, which /welcome's own specs depend on ────

test("no family (stub answers an empty list): /dashboard still lands on /welcome", async ({
  loggedInPage: page,
  request,
  stubSid,
}) => {
  test.skip(!stubSid, "seeds the session's families in the stub");
  await seedNoFamily(page, request);

  await page.goto("/dashboard");
  await expectWizard(page);
});

// ── a member is unaffected ──────────────────────────────────

test("with a family: / and /dashboard are Today, exactly as before", async ({
  loggedInPage: page,
  request,
  stubSid,
}) => {
  test.skip(!stubSid, "seeds the session's families in the stub");
  await seedOneFamily(page, request);

  await page.goto("/");
  await expectToday(page);
  await page.screenshot({ path: "e2e/.results/6023-root-member.png", fullPage: false });

  await page.goto("/dashboard");
  await expectToday(page);

  // The wizard is never shown to somebody who already has a family (#5409).
  await expect(page.getByRole("heading", { level: 1, name: /Welcome to Home OS/i })).toHaveCount(0);
});

// ── a failed read is not a newcomer (#5409) ─────────────────

test("a failed household read fails safe to Today — never /welcome, never /login", async ({
  loggedInPage: page,
}) => {
  // The other FORBIDDEN: a household this account isn't in. A refusal is an
  // answer, and it is not "you have no family". Nor is a 503.
  await page.route("**/bff/me/households", (route) =>
    route.fulfill({
      status: 403,
      json: { error: { code: "FORBIDDEN", message: "this account is not a member of the requested household" } },
    }),
  );

  await page.goto("/dashboard");
  await expectToday(page);
  await expect(page.getByRole("heading", { level: 1, name: /Welcome to Home OS/i })).toHaveCount(0);
  expect(new URL(page.url()).pathname).not.toBe("/welcome");
});
