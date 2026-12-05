import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import DashboardShell from "@/components/shared/DashboardShell";
import OnboardingGate from "@/components/onboarding/OnboardingGate";
import { REFRESH_COOKIE, SESSION_COOKIE } from "@/middleware";

export const metadata = {
  title: "Dashboard — Home OS",
};

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Auth guard, same rule as middleware.ts: either session cookie lets the
  // page render. With only the refresh cookie left (the id token cookie
  // expires with the token), the first /bff call renews the session silently
  // (#4423). If that refresh fails, lib/api.ts sends the browser to /login on
  // the 401 (#4620), so there is nothing more to do here.
  const cookieStore = cookies();
  const hasSession =
    !!cookieStore.get(SESSION_COOKIE)?.value || !!cookieStore.get(REFRESH_COOKIE)?.value;
  if (!hasSession) {
    redirect("/login");
  }

  // Onboarding gate (#6023): a signed-in person with NO family is sent to
  // /welcome, which until now nothing ever did. It wraps the shell rather than
  // its content, so a newcomer never sees a shell whose every nav item belongs
  // to a household they are not in, and every signed-in landing — /dashboard,
  // a deep link, a bookmark, the /auth/complete hand-off — passes through it.
  // Membership comes from GET /api/v1/me/households (the same query the shell
  // already runs), never from the home-os-household cookie; a read that fails
  // is "unknown" and draws Today, never /welcome (#5409).
  return (
    <OnboardingGate>
      <DashboardShell>{children}</DashboardShell>
    </OnboardingGate>
  );
}
