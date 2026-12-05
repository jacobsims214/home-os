import { test, expect, seedHouseholds, SESSION_COOKIE } from "./fixtures";
import type { Page } from "@playwright/test";

/**
 * Activity feed filtered to one credential (#4575) and by actor (#6053).
 *
 * A credential's page links to /dashboard/activity?entity_type=secret&
 * entity_id=<id>, which is where the agent's reads of that credential land
 * (activity_log action='read'). A person's page links to
 * /dashboard/activity?member=<person id>, "Their activity". The API has
 * filtered on all three params all along (apps/api/internal/activity/
 * handler.go, parseFilter); these specs are about the PAGE actually forwarding
 * them, which is what makes each link mean what it says instead of quietly
 * showing the whole family feed. Before #6053 the page read entity_type and
 * entity_id but never `member`, so a person's link showed everyone's changes.
 */

test.skip(!!process.env.E2E_BASE_URL, "needs the stub API");

const ACTIVITY = "/api/v1/activity";
const HOUSEHOLD = "0b9d4f1e-6a3c-4b8e-9f52-1c7d2a5e8b10";

/**
 * The people the actor filter offers. The stub answers `[]` for /people, and
 * the control is built from that list (a person with no login cannot have
 * written a row), so the spec has to supply a family the way the real API
 * would — the same route override dashboard/people uses (people.spec.ts).
 */
const PEOPLE = [
  { id: "p1", household_id: "h1", display_name: "Jacob Sims", relationship: "parent", allergies: [], color: "cyan", user_id: "u1" },
  { id: "p2", household_id: "h1", display_name: "Amber Sims", relationship: "parent", allergies: [], color: "violet", user_id: "u2" },
  { id: "p3", household_id: "h1", display_name: "Nora Sims", relationship: "child", allergies: [], color: "teal", user_id: null },
];

async function seedFamily(page: Page, request: Parameters<typeof seedHouseholds>[0]) {
  const token = (await page.context().cookies()).find((c) => c.name === SESSION_COOKIE)?.value ?? "";
  const sid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).sid;
  await seedHouseholds(request, sid, [
    { id: HOUSEHOLD, name: "Sims family", role: "owner", timezone: "America/Chicago" },
  ]);
  await page.route(/\/bff\/people(\?.*)?$/, (route) => route.fulfill({ json: { data: PEOPLE } }));
}

test("the filtered view forwards entity_type/entity_id and says what it is showing", async ({
  loggedInPage: page,
  request,
}) => {
  await seedFamily(page, request);
  const seen: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/bff/activity") seen.push(url.search);
  });

  await page.goto("/dashboard/activity?entity_type=secret&entity_id=s-1234");

  // Forwarded, not swallowed: both params reach the BFF (and so the API).
  await expect
    .poll(() => seen.some((q) => q.includes("entity_type=secret") && q.includes("entity_id=s-1234")))
    .toBe(true);
  // And the page tells the person what they are looking at.
  await expect(
    page.getByText(/every time an agent was given this credential/i),
  ).toBeVisible();
});

test("the unfiltered feed sends no entity filter at all", async ({ loggedInPage: page, request }) => {
  await seedFamily(page, request);
  const seen: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/bff/activity") seen.push(url.search);
  });

  await page.goto("/dashboard/activity");
  await expect.poll(() => seen.length).toBeGreaterThan(0);
  // A filter leaking in here would silently hide most of the family's history.
  for (const q of seen) {
    expect(q).not.toContain("entity_type");
    expect(q).not.toContain("entity_id");
    expect(q).not.toContain("member");
  }
  expect(ACTIVITY).toBe("/api/v1/activity");
});

/**
 * #6053: a person's "Their activity" link (dashboard/people/[id]/page.tsx)
 * carries `member=<person id>` and the page used to drop it on the floor, so
 * the link showed the whole family's changes under that person's name.
 */
test("a person's link forwards member and says whose trail it is", async ({ loggedInPage: page, request }) => {
  await seedFamily(page, request);
  const seen: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/bff/activity") seen.push(url.search);
  });

  await page.goto("/dashboard/activity?member=p1");

  // Forwarded, not swallowed: the filter reaches the API, so the row list is
  // that person's slice rather than the family's.
  await expect.poll(() => seen.some((q) => q.includes("member=p1"))).toBe(true);
  // And the page offers the way back to the whole history.
  await expect(page.getByRole("link", { name: /see all family activity/i })).toBeVisible();
  // The two filter controls are on the page, so a reader can change their mind
  // without editing a URL.
  await expect(page.getByTestId("activity-entity-filter")).toBeVisible();
  await expect(page.getByTestId("activity-actor-filter")).toBeVisible();
});

/**
 * Choosing an actor in the control rewrites the URL, which is the state: back
 * returns to the previous view and a copied link carries it (the same rule the
 * lists hub follows).
 */
test("choosing an actor puts member in the URL and refetches", async ({ loggedInPage: page, request }) => {
  await seedFamily(page, request);
  const seen: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/bff/activity") seen.push(url.search);
  });

  await page.goto("/dashboard/activity");
  await expect.poll(() => seen.length).toBeGreaterThan(0);
  seen.length = 0;

  await page.getByTestId("activity-actor-filter").click();
  // The people the stub answers with; the option only exists because the page
  // asked GET /people and the person has a login. Nora has none, so she is not
  // offered — she cannot have written a row (activity_log.actor_user_id).
  await expect(page.getByRole("option", { name: "Nora Sims" })).toHaveCount(0);
  await page.getByRole("option", { name: "Jacob Sims" }).click();

  await expect.poll(() => page.url()).toContain("member=");
  await expect.poll(() => seen.some((q) => q.includes("member="))).toBe(true);
});
