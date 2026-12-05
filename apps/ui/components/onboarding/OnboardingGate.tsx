"use client";

/**
 * The signed-in shell's onboarding gate (#6023).
 *
 * THE DEFECT: the wizard at /welcome worked, the membership gate worked, and
 * `GET /api/v1/me/households` answered — but nothing ever SENT a person with no
 * family there. Every signed-in landing drew Today, so the one screen built for
 * "you have no family yet" existed only at the end of a typed URL.
 *
 * WHERE THIS SITS, AND WHY. /welcome is not a page anybody navigates to from
 * inside the app (there is no nav entry for it — correctly: it is not a place,
 * it is a state). So the decision belongs wherever a signed-in person actually
 * arrives: the shell every signed-in page is drawn in. This gate wraps the
 * shell's content, which means a visit to /dashboard, a deep link to
 * /dashboard/bills, a bookmark or a notification link all pass through it —
 * exactly the "signed-in person lands here" moment the ticket asks for.
 *
 * Why not the `(dashboard)` LAYOUT (a server component): it sees cookies and
 * nothing else, so it cannot know membership without a BFF call on every
 * render; and it would have to duplicate the "unknown is not empty" rule that
 * already lives in one place. Why not `middleware.ts`: same problem, plus it
 * deliberately has no runtime Next imports so `node --test` can load it, and a
 * household fetch there would block every navigation in the app.
 *
 * COST: NONE. `useMyHouseholds()` is the same query the shell already runs for
 * the family chip and the role filter (`useNavSections`), same key
 * (`MY_HOUSEHOLDS_QUERY_KEY`), so this reads the cache — no extra request.
 *
 * THE RULE IS NOT RESTATED HERE: `mustOnboard` (lib/welcome/landing.ts) wraps
 * `welcomeState` (lib/welcome/membership.ts), the four-state decision the app
 * already uses to keep /welcome honest (#5409). Only an ANSWERED, EMPTY
 * household list sends anyone to the wizard. A read that failed — a session
 * race, an offline device, or the API's 403 for an account with no membership —
 * is `unknown`, and unknown draws the page the person asked for: it is never
 * guessed as "no family" (#5409) and never bounced to /login (#6023).
 *
 * The hand-off is `window.location.replace`, a full navigation, for the same
 * reason the wizard's own landing uses one: every cached query and the BFF's
 * household header belong to state that does not exist for someone with no
 * family, so nothing here may survive into /welcome. `replace` (not `assign`)
 * so Back from the wizard does not land on a Today that will only bounce
 * forward again.
 */

import { useEffect } from "react";
import { Skeleton } from "@mantine/core";
import { useMyHouseholds } from "@/components/shared/use-nav-role";
import { mustOnboard, WELCOME_PATH } from "@/lib/welcome/landing";

export default function OnboardingGate({ children }: { children: React.ReactNode }) {
  const households = useMyHouseholds();
  const incoming = mustOnboard({
    isLoading: households.isLoading,
    isError: households.isError,
    families: Array.isArray(households.data?.data) ? households.data.data.length : null,
  });

  useEffect(() => {
    if (incoming) window.location.replace(WELCOME_PATH);
  }, [incoming]);

  if (incoming) {
    // The person has no family, so there is no Today to draw (and drawing one
    // for a frame would be the same defect with a flicker). The screen says
    // what is happening instead of showing an empty household's skeleton.
    return (
      <div
        className="mx-auto w-full max-w-[1120px] px-4 pb-8 pt-4 md:px-6 md:pt-6"
        role="status"
        aria-live="polite"
        data-testid="onboarding-gate"
      >
        <p className="m-0 text-sm font-medium text-ink">Setting up your family hub...</p>
        <div className="mt-4 flex flex-col gap-3" aria-hidden>
          <Skeleton height={26} width={230} radius="sm" />
          <Skeleton height={72} radius="md" />
          <Skeleton height={72} radius="md" />
        </div>
      </div>
    );
  }

  // A member, an unknown read, or a read still in flight: draw the page. This
  // is the unchanged path for everyone who already belongs to a family.
  return <>{children}</>;
}
