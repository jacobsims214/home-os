"use client";

/**
 * Family activity — "see all" behind Today's panel (#4577).
 *
 * Today shows the newest four changes; this page is the rest of the trail, in
 * pages of 50, newest first. It exists because the panel's link has to go
 * somewhere that can actually show the history: the R1 war game needed "what
 * has the other adult done?" and "did anything get deleted?" answered, and four
 * rows is not an answer when the question is about last week.
 *
 * Every row carries the attribution the API records — the person, the agent it
 * came through (`via_agent` / `agent.name`), and the ready-made description — and
 * the same "gone" handling Today uses: a deletion says so, and a record that
 * 404s now says it was deleted since instead of opening a page that cannot show
 * it (lib/today/agenda.ts `activityTarget`).
 *
 * Role policy (#4689): only owner, family_manager, family_member and viewer may
 * read the feed. A housesitter or a vendor reaching this URL (a bookmark, a
 * back button) gets a plain explanation, not the panel: the API answers 403, and
 * the page says that rather than showing an error it cannot fix.
 *
 * ## The two filters (#6053)
 *
 * The table exists to answer "what changed about this property" and "what has
 * the other adult done", so the page narrows by ENTITY and by ACTOR. The API has
 * always answered both (`entity_type` / `entity_id` and `member`, activity
 * handler's parseFilter); before this ticket the page forwarded the first only
 * when a link handed it over and never read the second — so a person's "Their
 * activity" link (dashboard/people/[id]/page.tsx) showed the whole family feed.
 *
 * The URL is the state, as on every other filtered hub in the app
 * (dashboard/lists/page.tsx): back returns to the previous filter, and a link
 * another page builds is the same thing these controls build. `entity_type`
 * alone is one kind of record; `entity_type` AND `entity_id` together is one
 * record's own trail, which is what a credential's page links to.
 *
 * Read-only, deliberately: activity_log is append-only — inserted by migration 050's
 * triggers (plus one hand-written `read` INSERT in the MCP credential reveal,
 * apps/mcp/internal/credential/reveal.go) and never updated or deleted by app
 * code. This page has no write verb and must not grow one. See
 * architecture/activity-log-append-only for every row rewrite that exists.
 */

import { Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Card, Select } from "@mantine/core";
import { IconAlertTriangle, IconArrowLeft, IconFilter, IconHistory, IconRefresh } from "@tabler/icons-react";
import { NAV_ICON_STROKE } from "@/components/shared/nav-config";
import { useNavRole } from "@/components/shared/use-nav-role";
import { ActivityRowView } from "@/components/today/ActivityFeed";
import { canReadActivity, roleKnown } from "@/lib/resource-access";
import { ApiError, apiFetch } from "@/lib/api";
import type { ActivityRow } from "@/lib/today/agenda";
import { useActivityRecordExistence, useMe, usePeople } from "@/lib/today/api";
import {
  activityCopy,
  activityFilterSummary,
  activityHref,
  entityKindOptions,
  hasActivityFilter,
  personOptions,
  withEntityKind,
  withMember,
  type ActivityFilters,
} from "@/lib/today/activity-filters";

const PAGE_SIZE = 50;

interface ActivityPage {
  data: ActivityRow[];
  next_cursor: string | null;
}

/**
 * `useSearchParams` needs a Suspense boundary in the App Router, or the route
 * opts into client-side rendering for the whole page (same note as
 * dashboard/people/page.tsx and dashboard/activity's siblings).
 */
export default function ActivityPage() {
  return (
    <Suspense fallback={<ActivityLoading />}>
      <ActivityPageBody />
    </Suspense>
  );
}

/** The pre-filter loading card, also used while the route's params settle. */
function ActivityLoading() {
  return (
    <div className="mx-auto w-full max-w-[760px] px-4 pt-4 md:px-6 md:pt-6">
      <Card withBorder radius="md" padding="md" aria-busy="true">
        <div className="flex flex-col gap-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-4 animate-pulse rounded-sm bg-line" />
          ))}
        </div>
      </Card>
    </div>
  );
}

function ActivityPageBody() {
  const role = useNavRole();
  const router = useRouter();
  // The filters come from the URL, whether a link built them (#4575's
  // credential trail, a person's "Their activity") or a control on this page
  // did. Both are the same shape, so there is one code path for both.
  const params = useSearchParams();
  const filters: ActivityFilters = {
    entityType: params.get("entity_type") ?? undefined,
    entityId: params.get("entity_id") ?? undefined,
    member: params.get("member") ?? undefined,
  };
  const { entityType, entityId, member } = filters;
  const filtered = hasActivityFilter(filters);
  // Three states, not two: the role is unknown (GET /me/households in flight),
  // known and allowed, or known and refused. Only the last one is the
  // "not your access" message — telling a viewer they may not read the feed
  // while the request is still in flight would be a wrong answer, not a slow one.
  const known = roleKnown(role);
  const canRead = !known ? false : canReadActivity(role);
  // The viewer's own id, so their own writes read "You" here exactly as they do
  // on Today: the two surfaces share ActivityRowView, so they must agree.
  const me = useMe();
  const viewerUserId = me.data?.id ?? null;
  const people = usePeople(canRead);
  const peopleRows = people.data?.data ?? [];

  const feed = useInfiniteQuery({
    // Every filter is part of the key: a credential's trail, one person's
    // changes and the whole feed are different lists and must not share a
    // cache entry (switching the actor must not show the previous name's rows).
    queryKey: ["activity", "all", entityType ?? "", entityId ?? "", member ?? ""],
    queryFn: ({ pageParam }) =>
      apiFetch<ActivityPage>("/api/v1/activity", {
        params: {
          limit: PAGE_SIZE,
          cursor: pageParam ?? undefined,
          entity_type: entityType,
          entity_id: entityId,
          member,
        },
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: canRead,
    staleTime: 30_000,
    retry: false,
  });

  const entries = (feed.data?.pages ?? []).flatMap((p) => p.data ?? []);
  const exists = useActivityRecordExistence(entries, canRead);
  const forbidden = feed.error instanceof ApiError && feed.error.status === 403;

  // A filter change is a new URL, not local state (the app's shareable-view
  // rule), so a shared link and a tapped control mean the same thing.
  const go = (next: ActivityFilters) => router.replace(activityHref(next), { scroll: false });
  const kindChoices = entityKindOptions(role);
  const actorChoices = personOptions(peopleRows);
  const filterSummary = activityFilterSummary(filters, peopleRows);
  // The copy names the actor once the people list answers the id; before that
  // (and when the id is unknown) it is the neutral filter wording.
  const copy = activityCopy(filters, peopleRows);
  // The select shows a choice only when it has a label for it. A `member` the
  // people list does not answer (still loading, a user id, a person since
  // removed) is still applied by the API — the summary line below says so —
  // rather than printing a raw uuid in the control. The kind select follows the
  // same rule: a kind this role is not offered (a URL naming `membership`, or
  // one a later build added) must not print as a bare word in a control that
  // cannot re-select it.
  const actorValue = member && actorChoices.some((o) => o.value === member) ? member : null;
  const kindValue = entityType && kindChoices.some((o) => o.value === entityType) ? entityType : null;

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-4 pb-8 pt-4 md:px-6 md:pt-6">
      <div>
        <Link
          href="/dashboard"
          className="inline-flex min-h-11 items-center gap-1.5 text-[13px] font-semibold text-accent md:min-h-0"
        >
          <IconArrowLeft size={16} stroke={NAV_ICON_STROKE} aria-hidden />
          {filtered ? "Back" : "Today"}
        </Link>
        {/* The shell's header already prints "Family activity" (nav-config's
            ROUTE_TITLES), so this page does not repeat it: one h1 per screen. */}
        <p className="mt-1 text-sm text-ink-2">{copy.body}</p>
        {filtered && (
          <Link
            href="/dashboard/activity"
            className="mt-1 inline-flex min-h-11 items-center text-[13px] font-semibold text-accent"
          >
            See all family activity
          </Link>
        )}
      </div>

      {/* The two questions the log exists to answer, as two controls. Hidden
          for a role that cannot read the feed at all: the forbidden card
          below is the answer there, not a filter over nothing. Each choice
          rewrites the URL, so back works and a link carries the view. */}
      {canRead && !forbidden && (
        <div className="flex flex-col gap-3 sm:flex-row" data-activity-filters>
          <Select
            aria-label="What kind of record"
            placeholder="Everything"
            data={kindChoices}
            value={kindValue}
            onChange={(v) => go(withEntityKind(filters, v))}
            clearable
            searchable={kindChoices.length > 8}
            nothingFoundMessage="No kinds here"
            comboboxProps={{ withinPortal: true }}
            data-testid="activity-entity-filter"
            className="min-w-0 flex-1"
          />
          <Select
            aria-label="Who made the change"
            placeholder="Anyone"
            data={actorChoices}
            // A URL naming an actor this list does not know is still applied
            // by the API; the summary line below says so instead of the control
            // printing a raw uuid.
            value={actorValue}
            onChange={(v) => go(withMember(filters, v))}
            clearable
            searchable={actorChoices.length > 8}
            nothingFoundMessage="Only people with a login can have made a change"
            comboboxProps={{ withinPortal: true }}
            data-testid="activity-actor-filter"
            className="min-w-0 flex-1"
          />
        </div>
      )}

      {/* What is in force, in words, so the feed cannot be silently narrow. */}
      {canRead && !forbidden && filtered && (
        <p className="-mt-1 flex flex-wrap items-center gap-x-1.5 text-[13px] text-ink-3" data-activity-filter-summary>
          <IconFilter size={14} stroke={NAV_ICON_STROKE} aria-hidden />
          {filterSummary.subject}
          {filterSummary.actor ? (
            <>
              · by <b className="font-semibold text-ink-2">{filterSummary.actor}</b>
            </>
          ) : null}
          {/* A count, and an honest one: the feed pages, so "N changes" is
              only the total once there is no older page left. */}
          {entries.length > 0 ? (
            <span className="text-ink-3">
              · {feed.hasNextPage ? `${entries.length} so far` : `${entries.length} ${entries.length === 1 ? "change" : "changes"}`}
            </span>
          ) : null}
        </p>
      )}

      {known && (!canRead || forbidden) ? (
        <Card withBorder radius="md" padding="md" data-testid="activity-forbidden">
          <div className="flex items-start gap-3">
            <span className="grid h-9 w-9 flex-none place-items-center rounded-token-md bg-accent-soft text-accent" aria-hidden>
              <IconHistory size={20} stroke={NAV_ICON_STROKE} />
            </span>
            <div className="min-w-0">
              <p className="text-[15px] font-semibold text-ink">Activity isn&apos;t part of your access</p>
              <p className="mt-0.5 text-[13px] leading-snug text-ink-3">
                The family change history is readable by the family roles and a viewer. Your role can&apos;t read it, so
                there is nothing to show here — ask an owner if you need the history.
              </p>
            </div>
          </div>
        </Card>
      ) : !known || feed.isLoading ? (
        <Card withBorder radius="md" padding="md" aria-busy="true" data-testid="activity-loading">
          <div className="flex flex-col gap-3">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-4 animate-pulse rounded-sm bg-line" />
            ))}
          </div>
        </Card>
      ) : feed.error ? (
        <Card
          withBorder
          radius="md"
          padding="sm"
          role="alert"
          className="border-l-4 border-l-[var(--danger)]"
          data-testid="activity-error"
        >
          <div className="flex items-start gap-3">
            <IconAlertTriangle size={22} stroke={NAV_ICON_STROKE} className="mt-0.5 flex-none text-[var(--danger)]" aria-hidden />
            <div className="min-w-0">
              <p className="text-[15px] font-semibold text-ink">The activity history didn&apos;t load</p>
              <p className="mt-0.5 text-[13px] text-ink-2">
                This is a failed read, not an empty history — nothing here says the family has done nothing.
              </p>
              <Button
                size="xs"
                variant="default"
                mt="xs"
                leftSection={<IconRefresh size={16} stroke={NAV_ICON_STROKE} />}
                onClick={() => feed.refetch()}
              >
                Try again
              </Button>
            </div>
          </div>
        </Card>
      ) : entries.length === 0 ? (
        <Card withBorder radius="md" padding={0}>
          <div className="flex items-start gap-3 p-4" data-testid="activity-empty">
            <span className="grid h-9 w-9 flex-none place-items-center rounded-token-md bg-accent-soft text-accent" aria-hidden>
              <IconHistory size={20} stroke={NAV_ICON_STROKE} />
            </span>
            <div className="min-w-0">
              <p className="text-[15px] font-semibold text-ink">{copy.empty.title}</p>
              <p className="mt-0.5 text-[13px] leading-snug text-ink-3">{copy.empty.body}</p>
              {filtered && (
                <Button
                  size="xs"
                  variant="default"
                  mt="xs"
                  onClick={() => go({})}
                  data-testid="activity-clear-filters"
                >
                  Show all family activity
                </Button>
              )}
            </div>
          </div>
        </Card>
      ) : (
        <Card withBorder radius="md" padding={0} className="overflow-hidden">
          <ul className="m-0 list-none p-0">
            {entries.map((entry) => (
              <ActivityRowView
                key={entry.id}
                entry={entry}
                viewerUserId={viewerUserId}
                exists={exists.exists.get(entry.id)}
                people={peopleRows}
              />
            ))}
          </ul>
        </Card>
      )}

      {canRead && !forbidden && feed.hasNextPage && (
        <Button
          variant="default"
          onClick={() => feed.fetchNextPage()}
          loading={feed.isFetchingNextPage}
          data-testid="activity-more"
        >
          Show older changes
        </Button>
      )}
    </div>
  );
}
