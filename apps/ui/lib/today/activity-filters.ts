/**
 * The activity page's two filters — by entity and by actor (#6053).
 *
 * The API has answered both all along (apps/api/internal/activity/handler.go
 * parseFilter): `entity_type` / `entity_id` is "what changed about this
 * record", and `member` is "what did this person do" (a user id or a person id,
 * resolved through people.user_id in the household). The page forwarded the
 * first only when a link handed it over, and never read the second — so a
 * person's "Their activity" link (dashboard/people/[id]/page.tsx) landed on the
 * WHOLE family feed. These helpers are what the page and its unit tests share:
 * the option lists, the URL each choice builds, and the label a chosen member
 * gets.
 *
 * Everything here is pure and unit-tested with `node --test`
 * (activity-filters.test.mjs), because the parts that are easy to get wrong are
 * invisible in a screenshot:
 *
 * 1. A role must not be offered a kind the API would hide from it. The entity
 *    list is built with `canSeeEntity`, the UI mirror of roles.go's
 *    entityResources (lib/resource-access.ts), so a viewer never sees a
 *    "credential" option that would return nothing.
 * 2. A list item row's kind is `list_item`, not `list` — the feed writes both,
 *    and merging them would make "list item" unfilterable.
 * 3. Changing the kind drops `entity_id`. The two travel together only when a
 *    link built them together (a credential's trail); keeping a stale
 *    entity_id under a new kind asks the API for a row that cannot exist.
 */

// The `.ts` extension matters: `node --test` loads this file directly (Node
// strips the types), and a bare "./x" does not resolve there.
import { canSeeEntity } from "../resource-access.ts";

/** One choice in a filter select. */
export interface ActivityFilterOption {
  value: string;
  label: string;
}

/**
 * The kinds the feed actually logs, in the order a person scans for them
 * (things, money, upkeep, time, records, people, plans), with the product's own
 * word for each — the same words the search results use (lib/search/results.ts
 * KIND_LABELS), so one record has one name everywhere.
 *
 * Deliberately absent:
 *   - `household` — no trigger logs a household row (migration 078 says so);
 *   - `document` and `maintenance` — the pre-019/pre-039 names, repaired to
 *     `file` / `maintenance_task` by migration 078, so nothing writes them;
 *   - `membership` — the API's audit of who demoted whom (086, ResMemberAudit),
 *     which a family_member and a viewer may not read. Offering it would put a
 *     dead option in front of them and leak that such a feed exists.
 *
 * An option that can never return a row is a dead control, which is why the
 * list is these kinds and not every member of the database domain.
 */
export const ACTIVITY_ENTITY_KINDS: readonly (ActivityFilterOption & { description: string })[] = [
  { value: "property", label: "property", description: "the house or land itself" },
  { value: "room", label: "room", description: "a room on a property" },
  { value: "asset", label: "thing", description: "equipment and belongings" },
  { value: "vehicle", label: "vehicle", description: "cars and other vehicles" },
  { value: "pet", label: "pet", description: "pets and their records" },
  { value: "vendor", label: "contact", description: "tradespeople and vendors" },
  { value: "bill", label: "bill", description: "bills and their payments" },
  { value: "loan", label: "loan", description: "loans and balances" },
  { value: "budget", label: "budget", description: "budget categories" },
  { value: "maintenance_task", label: "upkeep task", description: "one upkeep job" },
  { value: "maintenance_schedule", label: "upkeep schedule", description: "a recurring job" },
  { value: "calendar", label: "calendar", description: "a calendar" },
  { value: "calendar_event", label: "event", description: "calendar events" },
  { value: "note", label: "note", description: "notes on any record" },
  { value: "file", label: "document", description: "uploaded files" },
  { value: "document_link", label: "document link", description: "a link between records" },
  { value: "secret", label: "credential", description: "credentials and who read them" },
  { value: "person", label: "person", description: "people in the family" },
  { value: "person_preference", label: "preference", description: "likes, dislikes and dietary needs" },
  { value: "list", label: "list", description: "a list itself" },
  { value: "list_item", label: "list item", description: "items on a list" },
  { value: "recipe", label: "recipe", description: "recipes" },
  { value: "meal_plan", label: "meal plan", description: "planned meals" },
  { value: "meal_feedback", label: "meal feedback", description: "how a meal went down" },
  { value: "guide", label: "guide", description: "how-to guides" },
  { value: "kb_doc", label: "reference", description: "the family reference" },
];

/**
 * The entity choices this role may actually see.
 *
 * `canSeeEntity` is the mirror of the API's table, so the list and the feed
 * agree: a viewer's feed has no credential rows (activity/handler.go sets
 * Filter.ExcludeEntityTypes from auth.HiddenEntityKinds), and a viewer is not
 * offered the option either. An unknown role is treated the way the rest of the
 * UI treats it — `canSeeEntity` fails closed to the family roles — but the page
 * only draws this once the role is known, so that case is theoretical.
 */
export function entityKindOptions(role: string | null | undefined): ActivityFilterOption[] {
  return ACTIVITY_ENTITY_KINDS.filter((k) => canSeeEntity(role, k.value)).map(({ value, label }) => ({
    value,
    label,
  }));
}

/**
 * The actor choices: the people in this family who can have acted.
 *
 * `member` resolves to activity_log.actor_user_id, so a person with no login
 * (a child with no account) cannot have written a row — offering them would be
 * an option that always returns nothing. `people.user_id` is the sign of a
 * login, and it is also what the API's filter resolves the person id through.
 */
export function personOptions(people: readonly { id: string; display_name: string; user_id?: string | null }[]): ActivityFilterOption[] {
  return people
    .filter((p) => !!p.user_id)
    .map((p) => ({ value: p.id, label: p.display_name }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The filters currently applied, as the page reads them from the URL. */
export interface ActivityFilters {
  entityType?: string;
  entityId?: string;
  member?: string;
}

/** True when the feed is narrowed at all — the page changes its copy and offers a reset. */
export function hasActivityFilter(f: ActivityFilters): boolean {
  return !!(f.entityType || f.entityId || f.member);
}

/**
 * True for one record's own trail (`entity_type` AND `entity_id` together, as a
 * credential's page builds it), which is the only case whose copy can say "this
 * credential" — a kind filter is many records, and a member filter is many
 * kinds.
 */
export function isRecordTrail(f: ActivityFilters): boolean {
  return !!f.entityType && !!f.entityId;
}

/**
 * The URL for a set of filters. The URL is the state (the app's shareable-view
 * rule, dashboard/lists/page.tsx `setQuery`): back returns to the previous
 * filter, and a link another page builds is the same thing a control builds.
 */
export function activityHref(f: ActivityFilters): string {
  const q = new URLSearchParams();
  if (f.entityType) q.set("entity_type", f.entityType);
  if (f.entityId) q.set("entity_id", f.entityId);
  if (f.member) q.set("member", f.member);
  const qs = q.toString();
  return qs ? `/dashboard/activity?${qs}` : "/dashboard/activity";
}

/**
 * Choose an entity kind. `entity_id` is dropped unless it belongs to the kind
 * being chosen: a credential's id under "bill" is a pair the API cannot match,
 * and the reader would see an empty feed that looks like a failed filter.
 */
export function withEntityKind(f: ActivityFilters, kind: string | null): ActivityFilters {
  if (!kind) return { member: f.member };
  return {
    entityType: kind,
    entityId: kind === f.entityType ? f.entityId : undefined,
    member: f.member,
  };
}

/** Choose an actor (a person id), or nobody. */
export function withMember(f: ActivityFilters, member: string | null): ActivityFilters {
  return { entityType: f.entityType, entityId: f.entityId, member: member || undefined };
}

/**
 * The name to print for a chosen actor, or null when the URL names an id this
 * household's people list does not answer (a user id rather than a person id,
 * or a person since removed). Null means "say something neutral", never "blank
 * the row": the filter is still applied by the API either way.
 */
export function memberLabel(
  member: string | undefined,
  people: readonly { id: string; display_name: string; user_id?: string | null }[],
): string | null {
  if (!member) return null;
  const person = people.find((p) => p.id === member || p.user_id === member);
  return person?.display_name ?? null;
}

/**
 * The one-line "what is in force" label, in words, so a narrowed feed cannot be
 * mistaken for a quiet family. The actor is null when the URL names an id this
 * household's people list does not answer — the filter is still applied by the
 * API, so the caller says "one member" rather than pretending there is none.
 */
export function activityFilterSummary(
  f: ActivityFilters,
  people: readonly { id: string; display_name: string; user_id?: string | null }[],
): { subject: string; actor: string | null } {
  // A kind this build has no label for (a URL naming an old or a role-hidden
  // kind) still narrows the feed, so the summary must not say "every kind".
  const named = !f.entityType || ACTIVITY_ENTITY_KINDS.some((k) => k.value === f.entityType);
  const subject = isRecordTrail(f)
    ? "One record's trail"
    : f.entityType
      ? named
        ? "One kind of record"
        : "One kind of record (not in this list)"
      : "Every kind of record";
  if (!f.member) return { subject, actor: null };
  return { subject, actor: memberLabel(f.member, people) ?? "one member" };
}

/** The sentence under the heading: what this view is showing. */
export function activityCopy(
  f: ActivityFilters,
  people: readonly { id: string; display_name: string; user_id?: string | null }[] = [],
): { body: string; empty: { title: string; body: string } } {
  if (isRecordTrail(f) && f.entityType === "secret") {
    return {
      body:
        "Every time an agent was given this credential, newest first, with who asked and which assistant read it.",
      empty: {
        title: "No agent has used this credential yet",
        body:
          "Each time an agent reads this credential, a row appears here: who asked, which assistant, and when. Nothing here means nothing has been read.",
      },
    };
  }
  // A person's own trail is the R1 question ("what has the other adult done?"),
  // so it says whose it is rather than "a filter". The name is used only when
  // this household's people list answers it; otherwise the neutral wording.
  const who = memberLabel(f.member, people);
  if (who) {
    return {
      body: `Every change ${who} made, newest first, with the assistant any of it came through.`,
      empty: {
        title: `Nothing recorded from ${who} yet`,
        body:
          "Their changes appear here as they make them. This is their slice of the log — the rest of the family's history is still there under See all family activity.",
      },
    };
  }
  if (hasActivityFilter(f)) {
    return {
      body: "The changes that match this filter, newest first, with the person who made each one.",
      empty: {
        title: "Nothing matches this filter",
        body:
          "No change here fits what is selected. Widen it — or see all family activity — and the rest of the history is still there; this is a filtered view, not an empty log.",
      },
    };
  }
  return {
    body:
      "Every change in this family, newest first, with the person who made it and the assistant it came through.",
    empty: {
      title: "No changes yet",
      body:
        "Every create, update and delete in this family lands here with who did it. It starts filling as soon as anyone — or their assistant — changes something.",
    },
  };
}
