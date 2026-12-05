"use client";

/**
 * `/` — the front door (#6023).
 *
 * It used to be a server component that answered `redirect("/login")` to
 * EVERYBODY, signed in or not. For a signed-in person that was not a no-op: the
 * login page immediately `location.replace()`s into `/api/auth/login` and on to
 * Dex, so opening the app's own root started a SECOND sign-in. And it never
 * reached Today, let alone the onboarding wizard.
 *
 * Now `/` is a signpost, and it asks the same question every other sign-in
 * landing asks:
 *
 *   - a signed-out visitor never gets here: `/` is a protected path, so
 *     middleware.ts answers 307 /login?redirect=%2F first (which is also what
 *     keeps the return path working). Nothing below runs without a session.
 *   - signed in: `landingPath()` decides between /welcome and /dashboard from
 *     the app's one household source, `GET /api/v1/me/households` — never from
 *     the `home-os-household` cookie, which the auth callback clears on every
 *     sign-in (#4574, the #5307 race).
 *
 * While the list is in flight `landingPath()` returns null and this renders the
 * app's loading state rather than guessing a destination: sending a member to
 * /welcome, or a newcomer to Today, for one frame is the same defect with a
 * flicker. A failed read falls back to Today (landing.ts), where the shell's
 * OnboardingGate re-decides later — never to /welcome, never to /login.
 */

import { useEffect } from "react";
import { Skeleton } from "@mantine/core";
import { useMyHouseholds } from "@/components/shared/use-nav-role";
import { landingPath } from "@/lib/welcome/landing";

export default function HomePage() {
  const households = useMyHouseholds();
  const destination = landingPath({
    isLoading: households.isLoading,
    isError: households.isError,
    families: Array.isArray(households.data?.data) ? households.data.data.length : null,
  });

  useEffect(() => {
    // A full navigation, like every other landing decision in the app: nothing
    // rendered at `/` belongs to the family the person is about to enter.
    if (destination) window.location.replace(destination);
  }, [destination]);

  return (
    <div
      className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6"
      role="status"
      aria-live="polite"
      data-page="home"
    >
      <p className="m-0 text-sm font-medium text-ink">Opening Home OS...</p>
      <div className="w-full max-w-[320px]" aria-hidden>
        <Skeleton height={22} radius="sm" />
        <Skeleton height={22} mt={8} radius="sm" width="70%" />
      </div>
    </div>
  );
}
