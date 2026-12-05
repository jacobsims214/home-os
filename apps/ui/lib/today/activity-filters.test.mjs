// Run: npm test (node --test; Node >= 23.6 strips TypeScript types natively).
//
// Guards the two filters the activity page has to get right (#6053):
//
//  1. BY ENTITY. A role is never offered a kind the API hides from it, and a
//     kind nobody writes (or one a role may not read, like `membership`) is
//     not an option at all — an option that always returns nothing teaches the
//     reader that the filter is broken.
//
//  2. BY ACTOR. `member` is a person id the API resolves through
//     people.user_id, so a person with no login cannot be an actor; and the
//     "Their activity" link on a person's page must land on that person's
//     changes, not the whole family's (which is what it did before: the page
//     never read the param).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ACTIVITY_ENTITY_KINDS,
  activityCopy,
  activityFilterSummary,
  activityHref,
  entityKindOptions,
  hasActivityFilter,
  isRecordTrail,
  memberLabel,
  personOptions,
  withEntityKind,
  withMember,
} from "./activity-filters.ts";

const people = [
  { id: "p1", display_name: "Jacob Sims", user_id: "u1" },
  { id: "p2", display_name: "Amber Sims", user_id: "u2" },
  { id: "p3", display_name: "Nora Sims", user_id: null },
];

test("a viewer is offered entity kinds it may read, and never a credential", () => {
  const values = entityKindOptions("viewer").map((o) => o.value);
  assert.ok(values.includes("bill"), "a viewer reads bills, so the option exists");
  assert.ok(values.includes("file"), "a viewer reads documents");
  assert.ok(!values.includes("secret"), "a viewer's feed has no credential rows (#4448)");
  // The vocabulary the migration domain and the API agree on.
  assert.ok(!values.includes("membership"), "membership audit is family managers only (#5518)");
  assert.ok(!values.includes("household"), "no trigger logs a household row");
});

test("a housesitter is not offered what its role cannot read", () => {
  const sitter = entityKindOptions("housesitter").map((o) => o.value);
  assert.ok(sitter.includes("pet"), "the sitter's whole job is the pets");
  assert.ok(!sitter.includes("bill"), "no money for a housesitter");
  assert.ok(!sitter.includes("secret"));
  assert.ok(!sitter.includes("membership"));
});

test("every option is a kind the feed actually writes, once each", () => {
  const values = ACTIVITY_ENTITY_KINDS.map((k) => k.value);
  assert.equal(new Set(values).size, values.length, "no duplicate kind");
  // 078 repaired these two; nothing writes the old names any more.
  assert.ok(!values.includes("document"));
  assert.ok(!values.includes("maintenance"));
  // A list item is its own kind — merging it into `list` would make the items
  // of a list unfilterable, which is the question people actually ask.
  assert.ok(values.includes("list_item"));
  assert.ok(values.includes("list"));
});

test("an unknown role still gets the kinds the family roles share", () => {
  // `canSeeEntity` fails closed to the family roles; the page only draws this
  // once the role is known, so this is the never-reached path, not a policy.
  assert.ok(entityKindOptions(null).some((o) => o.value === "bill"));
  assert.ok(!entityKindOptions("nonsense").some((o) => o.value === "secret"));
});

test("the actor list is the people with a login, sorted", () => {
  assert.deepEqual(personOptions(people), [
    { value: "p2", label: "Amber Sims" },
    { value: "p1", label: "Jacob Sims" },
  ]);
  // Nora has no user_id: she cannot have written a row, so she is not offered.
  assert.ok(!personOptions(people).some((o) => o.value === "p3"));
});

test("choosing a kind keeps a record trail only under the same kind", () => {
  const cred = { entityType: "secret", entityId: "s-1" };
  assert.deepEqual(withEntityKind(cred, "secret"), { entityType: "secret", entityId: "s-1", member: undefined });
  // A new kind drops the id: secret s-1 is not a bill.
  assert.deepEqual(withEntityKind(cred, "bill"), { entityType: "bill", entityId: undefined, member: undefined });
  // Clearing the kind keeps nothing but the actor.
  assert.deepEqual(withEntityKind({ ...cred, member: "p1" }, null), { member: "p1" });
});

test("choosing an actor keeps the entity filters and clearing drops it", () => {
  const base = { entityType: "bill", entityId: "b-1" };
  assert.deepEqual(withMember(base, "p1"), { ...base, member: "p1" });
  assert.deepEqual(withMember({ ...base, member: "p1" }, null), { ...base, member: undefined });
  assert.deepEqual(withMember(base, ""), { ...base, member: undefined });
});

test("the URL is the state, and an empty filter is the plain page", () => {
  assert.equal(activityHref({}), "/dashboard/activity");
  assert.equal(activityHref({ entityType: "bill" }), "/dashboard/activity?entity_type=bill");
  assert.equal(
    activityHref({ entityType: "secret", entityId: "s 1", member: "p1" }),
    "/dashboard/activity?entity_type=secret&entity_id=s+1&member=p1",
  );
  // A person's "Their activity" link keeps working as it was written.
  assert.equal(activityHref({ member: "p1" }), "/dashboard/activity?member=p1");
});

test("one record's trail is the only view called a record trail", () => {
  assert.equal(isRecordTrail({ entityType: "secret", entityId: "s-1" }), true);
  assert.equal(isRecordTrail({ entityType: "secret" }), false, "a kind is many records");
  assert.equal(isRecordTrail({ member: "p1" }), false);
  assert.equal(hasActivityFilter({}), false);
  assert.equal(hasActivityFilter({ member: "p1" }), true);
  assert.equal(hasActivityFilter({ entityType: "bill" }), true);
});

test("a member id this household does not know prints nothing rather than a guess", () => {
  assert.equal(memberLabel("p1", people), "Jacob Sims");
  // A user id resolves to the person, the same way the API's filter does.
  assert.equal(memberLabel("u2", people), "Amber Sims");
  assert.equal(memberLabel("gone", people), null);
  assert.equal(memberLabel(undefined, people), null);
});

test("copy names the view it is showing, and a filtered empty is not an empty log", () => {
  // A credential's trail keeps its own, specific sentence.
  assert.match(activityCopy({ entityType: "secret", entityId: "s-1" }).body, /given this credential/i);
  // A person's trail names them, because "what has the other adult done?" is
  // the question R1 could not answer.
  assert.match(activityCopy({ member: "p1" }, people).body, /Every change Jacob Sims made/);
  assert.match(activityCopy({ member: "u2" }, people).empty.title, /Nothing recorded from Amber Sims yet/);
  // An id the people list does not answer falls back to the neutral wording,
  // never to a raw uuid and never to "nothing ever happened".
  const unknownActor = activityCopy({ member: "gone" }, people);
  assert.doesNotMatch(unknownActor.body, /gone/);
  assert.match(unknownActor.empty.body, /rest of the history is still there/i);
  // Any other filter is a filter: the empty state must not claim nothing ever happened.
  const filtered = activityCopy({ entityType: "bill" });
  assert.match(filtered.empty.body, /rest of the history is still there/i);
  assert.doesNotMatch(filtered.empty.title, /No changes yet/);
  // The unfiltered page still says what it is.
  assert.match(activityCopy({}).body, /Every change in this family/i);
  assert.equal(activityCopy({}).empty.title, "No changes yet");
});

test("the summary says what is in force, and never hides a filter it cannot name", () => {
  assert.deepEqual(activityFilterSummary({}, people), { subject: "Every kind of record", actor: null });
  assert.deepEqual(activityFilterSummary({ entityType: "secret", entityId: "s-1" }, people), {
    subject: "One record's trail",
    actor: null,
  });
  assert.deepEqual(activityFilterSummary({ entityType: "bill", member: "p1" }, people), {
    subject: "One kind of record",
    actor: "Jacob Sims",
  });
  // The filter is applied by the API even when the name is unknown, so the
  // summary cannot imply the feed is unfiltered.
  assert.deepEqual(activityFilterSummary({ member: "gone" }, people), {
    subject: "Every kind of record",
    actor: "one member",
  });
  // A kind this build has no label for still narrows the feed; saying "every
  // kind" would be a lie about a filtered view.
  assert.equal(activityFilterSummary({ entityType: "membership" }, people).subject, "One kind of record (not in this list)");
});
