import type { Page, Route, TestInfo } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, expectNoHorizontalOverflow, onlyOn } from "./fixtures";

/**
 * Notifications is a real page (#5723), per KB design/app-shell.md and
 * architecture/ui-notifications.md.
 *
 * THE BUG THIS PINS DOWN. `notification_find` served 16 unread of 22 while
 * `/dashboard/notifications` rendered "404 Page not found" — the app tree had
 * no `notifications` route at all — and no nav surface linked to it. The
 * assistant said "here is your queue" and the person tapped and found nothing.
 * That is R4's D1/P1, the worst failure mode this product has.
 *
 * WHAT THIS PROVES, at 390 px and from 768 px up:
 *   1. the URL renders the page, not a 404, and it is reachable from the nav
 *      (the More sheet's Notifications row on a phone, the sidebar's own row
 *      from 768 px) — not URL typing;
 *   2. the page draws the SAME rows the bell draws, off the same
 *      ["notifications"] query: the same count, the same ids, the actor, the
 *      action in full, and the scope in words;
 *   3. mark-read is one row at a time, PATCH /notifications/{id}/read, no bulk
 *      call (#4947), and the count agrees with the bell after it;
 *   4. an empty queue explains what will land there, a failed read says so with
 *      Try again, and neither reads as "nothing matched";
 *   5. the page is axe-clean and never scrolls sideways at 390 px.
 *
 * The rows are stubbed with page.route, as notifications.spec.ts does, so each
 * state is exact. The page, the panel and the query are the real code.
 */

const HOME = "/dashboard";
const PAGE = "/dashboard/notifications";

/** A row as the REST API returns it (created_at is Go's http.TimeFormat). */
const row = (over: Record<string, unknown> = {}) => ({
  id: "n1",
  household_id: "h1",
  type: "item_changed",
  title: "Amber (via moltis) updated bill \"Internet\" (amount)",
  body: "You created this bill. Changed: amount.",
  entity_type: "bill",
  entity_id: "b1",
  created_at: new Date(Date.now() - 2 * 3600_000).toUTCString(),
  ...over,
});

const ROWS = [
  row({ id: "n1" }),
  row({
    id: "n2",
    type: "bill_due",
    title: "Duke Energy due soon",
    body: "Payment of $142.18 due on Wed Nov 19",
    entity_type: "bill",
    entity_id: "b2",
    created_at: new Date(Date.now() - 26 * 3600_000).toUTCString(),
  }),
  row({
    id: "n3",
    type: "calendar_alarm",
    title: "Uncle Kevin arrives",
    body: "Starts Thu Jan 2, 4:15 PM EST at RDU",
    entity_type: "calendar_event",
    entity_id: "e1",
    created_at: new Date(Date.now() - 3 * 60_000).toUTCString(),
  }),
];

/** Answers GET /bff/notifications with `rows`, and records PATCHes. */
async function stubNotifications(
  page: Page,
  rows: unknown[],
  opts: { failList?: boolean; failMark?: boolean } = {},
): Promise<() => string[]> {
  const writes: string[] = [];
  await page.route("**/bff/notifications**", (route: Route) => {
    if (route.request().method() === "PATCH") {
      writes.push(route.request().url());
      if (opts.failMark) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
      return route.fulfill({ status: 204, body: "" });
    }
    if (opts.failList) {
      return route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "boom" } } });
    }
    return route.fulfill({ json: { data: rows } });
  });
  // A row's link navigates; keep the detail page from 404-ing.
  await page.route("**/bff/bills/**", (route) =>
    route.fulfill({ json: { data: { id: "b1", name: "Internet", amount: "70" } } }),
  );
  return () => writes;
}

/** Saves a screenshot next to the test's other output (#4533's convention). */
async function snap(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function expectNoSeriousAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const bad = violations
    .filter((v) => v.impact === "critical" || v.impact === "serious")
    .map((v) => `${v.impact} ${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")} ${n.html.slice(0, 160)}`).join(" | ")}`);
  expect(bad, "critical/serious axe violations").toEqual([]);
}

/** Opens the bell's panel (the desktop popover; the phone sheet is below). */
const bell = (page: Page) => page.locator("header").getByRole("button", { name: /^Notifications/ });

test.describe("notifications page: the URL the agent recites (#5723)", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test.beforeEach(() => onlyOn("phone"));

  test("the page renders instead of a 404, from the More sheet, and shows the queue the agent names", async ({
    loggedInPage: page,
  }, testInfo) => {
    await stubNotifications(page, ROWS);
    await page.goto(HOME);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // Reachable from the nav, not URL typing: More (tap 1) → Notifications
    // (tap 2). Before this ticket there was no route and no row.
    await page.getByTestId("tab-bar").getByRole("button", { name: "More" }).click();
    const more = page.getByRole("dialog", { name: "More" });
    await expect(more).toBeVisible();
    const rowButton = more.getByRole("button", { name: /^Notifications/ });
    await expect(rowButton).toContainText("3");
    await rowButton.click();

    // The More sheet's Notifications row opens the BELL's panel (that is what it
    // always did, #4563). From there, "See all notifications" — the link this
    // ticket adds to the sheet/popover — lands on the page. That is the phone's
    // two-tap route to a durable surface: More → Notifications → See all.
    const panel = page.getByRole("dialog", { name: "Notifications" });
    await expect(panel).toBeVisible();
    await panel.getByRole("link", { name: "See all notifications" }).click();

    await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
    // The sheet that opened the page is transient and closes on navigation;
    // wait for it to leave the DOM before asserting or running axe, so a
    // still-animating dialog cannot double-match text or report a contrast
    // finding against a panel that is on its way out.
    await expect(page.getByRole("dialog", { name: "Notifications" })).toHaveCount(0);
    const pageFrame = page.getByTestId("notifications-page");
    await expect(pageFrame).toBeVisible();
    // The header h1 says what the page is — not "Home OS", not a 404.
    await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();
    await expect(page.getByText("404", { exact: false })).toHaveCount(0);

    // The same rows the agent's notification_find returns: the actor, the
    // action in full, the body, and the scope in words.
    await expect(pageFrame.getByText("3 unread")).toBeVisible();
    await expect(pageFrame.getByText("Amber via moltis", { exact: false })).toBeVisible();
    await expect(pageFrame.getByText(/updated bill "Internet" \(amount\)/)).toBeVisible();
    await expect(pageFrame.getByText("You created this bill. Changed: amount.")).toBeVisible();
    await expect(pageFrame.getByText("Only you").first()).toBeVisible();
    await expect(pageFrame.getByText("Family-wide").first()).toBeVisible();
    // Newest first, grouped: New (unread) then Earlier once one is read.
    await expect(pageFrame.getByRole("heading", { name: "New" })).toBeVisible();

    // The bell still agrees: same query, same count.
    await expect(bell(page)).toHaveAccessibleName("Notifications, 3 unread");

    await expectNoHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
    await snap(page, testInfo, "notifications-page-390");
  });

  test("mark-read on the page is one row at a time, and the bell's count follows", async ({
    loggedInPage: page,
  }, testInfo) => {
    const writes = await stubNotifications(page, ROWS);
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();

    const item = page.locator("li", { hasText: 'updated bill "Internet"' });
    await item.getByRole("button", { name: /^Mark read/ }).click();

    await expect.poll(() => writes()).toEqual([expect.stringMatching(/\/bff\/notifications\/n1\/read$/)]);
    expect(writes().some((u) => /read-all|mark-all|all/i.test(u))).toBe(false);
    expect(writes()).toHaveLength(1);

    await expect(page.getByText("2 unread")).toBeVisible();
    await expect(bell(page)).toHaveAccessibleName("Notifications, 2 unread");
    await snap(page, testInfo, "notifications-page-390-one-read");
  });

  test("an empty queue says what will land there, not a blank page", async ({ loggedInPage: page }, testInfo) => {
    await stubNotifications(page, []);
    await page.goto(PAGE);
    await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();

    const empty = page.getByTestId("notifications-empty");
    await expect(empty).toBeVisible();
    await expect(empty.getByText("Nothing needs you right now")).toBeVisible();
    await expect(empty.getByText(/This is where the family's notices land/)).toBeVisible();
    await expect(page.getByText("All caught up")).toBeVisible();
    await expect(page.locator("header .mantine-Indicator-indicator")).toHaveCount(0);
    await expectNoSeriousAxeViolations(page);
    await snap(page, testInfo, "notifications-page-390-empty");
  });

  test("a failed read is an error with Try again, never a blank queue", async ({ loggedInPage: page }) => {
    await stubNotifications(page, [], { failList: true });
    await page.goto(PAGE);

    const err = page.getByTestId("notifications-error");
    await expect(err).toBeVisible();
    await expect(err.getByText("Notifications didn't load")).toBeVisible();
    await expect(err.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByTestId("notifications-empty")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
  });
});

test.describe("notifications page 1440px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  test.beforeEach(() => onlyOn("desktop"));

  test("the sidebar row opens the page, which carries the same rows as the bell's popover", async ({
    loggedInPage: page,
  }, testInfo) => {
    await stubNotifications(page, ROWS);
    await page.goto(HOME);

    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav.getByRole("link", { name: "Notifications", exact: true })).toBeVisible();
    await nav.getByRole("link", { name: "Notifications", exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
    await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();

    await expect(page.getByText("3 unread")).toBeVisible();
    await expect(page.getByText(/updated bill "Internet" \(amount\)/)).toBeVisible();
    await expect(page.getByText("Duke Energy due soon")).toBeVisible();
    await expect(page.getByText("Uncle Kevin arrives")).toBeVisible();

    // The page is a reading column, not the bell's 380 px popover, and not the
    // shell's 1120 px content wrapper (`main > div`). Assert on the page's own
    // frame (#5723): the 760 px column the page declares.
    const column = page.getByTestId("notifications-page");
    const box = (await column.boundingBox())!;
    expect(Math.round(box.width)).toBe(760);

    await expectNoSeriousAxeViolations(page);
    await snap(page, testInfo, "notifications-page-1440");
  });
});
