"use client";

/**
 * Notifications on the phone, as a page (#5723). The header bell's bottom sheet
 * works, but on a phone a person also needs somewhere to go BACK to: a notice
 * they read an hour ago, a bill reminder they want to find again, the thing an
 * agent told them was in "your queue". Before this, `/dashboard/notifications`
 * was a 404 — the app tree had no `notifications` route at all — while
 * `notification_find` served 16 unread of 22. The assistant said "here is your
 * queue" and the person tapped and found nothing.
 *
 * WHAT IT IS: the SAME panel the bell opens (`NotificationsPanel`), on its own
 * route, off the SAME [`notifications`] query. Not a second list. The bell and
 * the More sheet's Notifications row render that panel inside a Drawer/Popover;
 * this page renders it in the shell's main column. One component, one query,
 * one set of row states and buttons, so the count on the bell, the pill in the
 * More sheet and this page can never disagree — and mark-read here is the same
 * per-row PATCH /api/v1/notifications/{id}/read, never a bulk call (#4947).
 *
 * WHY A PAGE AND NOT ONLY A SHEET. The sheet is a transient panel with a focus
 * trap and 240 ms of motion; a page is where the browser's Back button, a deep
 * link from an agent's reply and a screen reader's heading outline all land.
 * `notification_find` returns rows an agent can name; the page gives those rows
 * a URL a person can reach without asking the agent again.
 *
 * Roles (#4689, decisions/2026-11-15-role-policy.md): notifications read is
 * ResNotifications = rolesEveryone in apps/api/internal/auth/roles.go. Every
 * role reads its OWN rows — the API's `visibleSQL` scopes to the caller's
 * household and user — so this page draws for everyone, housesitter and vendor
 * included, and each of them sees only what they may see. There is no "not your
 * access" state to draw: the API never refuses this read to a signed-in
 * household member.
 *
 * ONE H1 PER SCREEN. The shell's header already says "Notifications"
 * (ROUTE_TITLES in components/shared/nav-config.ts — the section is on the nav
 * now), so the panel renders WITHOUT its own h2, exactly as it does in the
 * phone sheet whose Drawer header is the h2.
 *
 * Geometry is the Family activity page's frame (#4577): full width on a phone,
 * a 760 px reading column from md up, no horizontal overflow at 375 px. The
 * list scrolls the page, not a fixed box, because there is no sheet body to fit
 * and no tab bar inside main to leave room for.
 */

import Link from "next/link";
import { IconArrowLeft } from "@tabler/icons-react";
import NotificationsPanel from "@/components/notifications/NotificationsPanel";
import { NAV_ICON_STROKE } from "@/components/shared/nav-config";

export default function NotificationsPage() {
  return (
    <div
      className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-4 pb-8 pt-4 md:px-6 md:pt-6"
      data-testid="notifications-page"
    >
      <div>
        <Link
          href="/dashboard"
          className="inline-flex min-h-11 items-center gap-1.5 text-[13px] font-semibold text-accent md:min-h-0"
        >
          <IconArrowLeft size={16} stroke={NAV_ICON_STROKE} aria-hidden />
          Today
        </Link>
        <p className="mt-1 text-sm text-ink-2">
          Everything that needs you: bills due, home upkeep, calendar reminders, and the
          changes someone made to what you added — newest first, with who did it and which
          assistant it came through.
        </p>
      </div>

      {/* The panel owns its own loading, error, empty and filled states, and
          its own empty copy ("Nothing needs you right now", what will land
          here and when); the page adds no second one. It is the same panel the
          bell and the More sheet render, so the empty and error states a
          person sees here are the ones they already know from the sheet. */}
      <NotificationsPanel heading={false} />
    </div>
  );
}
