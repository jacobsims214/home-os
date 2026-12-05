// Run: npm test (node --test strips the TypeScript types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SUBJECT_KIND_LABELS,
  SUBJECT_KINDS,
  SUBJECT_KIND_ENDPOINTS,
  initialSubject,
  isSubjectKind,
  storedSubjectIsOffered,
  subjectKindOf,
  subjectOptionLabel,
  subjectPatch,
} from "./subjects.ts";

test("SUBJECT_KINDS mirrors the API's SubjectKinds (apps/api/internal/file/model.go)", () => {
  // The API is the gate: a kind offered here that it refuses is a button that
  // always fails, and one it accepts but this omits is a move the family can't
  // make. The Go side asserts the same list in subject_test.go.
  assert.deepEqual([...SUBJECT_KINDS].sort(), [
    "asset",
    "bill",
    "household",
    "loan",
    "maintenance_task",
    "person",
    "pet",
    "property",
    "vehicle",
    "vendor",
  ]);
  // `room` is accepted by the API but NOT offered here: a room can only be
  // listed through its property, so the picker would be a dead end.
  assert.equal(SUBJECT_KINDS.includes("room"), false);
  // The family comes first: re-pointing a document back to the family is the
  // common correction.
  assert.equal(SUBJECT_KINDS[0], "household");
});

test("a kind the API refuses is not offered, and says why in the source", () => {
  // `secret`: a document moved onto a credential vanishes for housemates who
  // cannot read secrets (#4689, #4775).
  assert.equal(isSubjectKind("secret"), false);
  // `file`/`note`: a document filed against another document is a LINK, which
  // is document_links' object, not this page's.
  assert.equal(isSubjectKind("file"), false);
  assert.equal(isSubjectKind("note"), false);
  // Kinds with no page: the document would be filed where nobody can see it.
  for (const kind of ["budget", "list", "recipe", "meal_plan", "guide", "calendar", "calendar_event"]) {
    assert.equal(isSubjectKind(kind), false, kind);
  }
  assert.equal(isSubjectKind(null), false);
  assert.equal(isSubjectKind(""), false);
  assert.equal(isSubjectKind("vehicle"), true);
});

test("every offered kind has a label, a noun and a list endpoint", () => {
  for (const kind of SUBJECT_KINDS) {
    assert.ok(SUBJECT_KIND_LABELS[kind], `${kind} has no label`);
    assert.ok(kind in SUBJECT_KIND_ENDPOINTS, `${kind} has no endpoint entry`);
    // The picker offers no dead end: every kind either lists its records or
    // needs no list at all (the family IS the record).
    assert.ok(
      kind === "household" ? SUBJECT_KIND_ENDPOINTS[kind] === null : !!SUBJECT_KIND_ENDPOINTS[kind],
      `${kind} is offered but cannot list its records`,
    );
  }
  assert.equal(SUBJECT_KIND_LABELS.household, "The whole family");
  assert.equal(SUBJECT_KIND_LABELS.vehicle, "Vehicle");
});

test("subjectKindOf reads a stored subject, and an unknown kind is null not a guess", () => {
  assert.equal(subjectKindOf({ entity_type: "vehicle" }), "vehicle");
  assert.equal(subjectKindOf({ entity_type: "household" }), "household");
  // An old row or a new kind this build predates: no claim, no crash.
  assert.equal(subjectKindOf({ entity_type: "secret" }), null);
  assert.equal(subjectKindOf({ entity_type: "something_new" }), null);
  assert.equal(subjectKindOf({}), null);
});

test("subjectOptionLabel names a vehicle the way the upkeep screen does", () => {
  assert.equal(subjectOptionLabel("vehicle", { id: "v1", year: 2019, make: "Subaru", model: "Outback" }), "2019 Subaru Outback");
  assert.equal(subjectOptionLabel("vehicle", { id: "v1", make: "Subaru" }), "Subaru");
  assert.equal(subjectOptionLabel("property", { id: "p1", name: "  The lake house " }), "The lake house");
  // A record with no name still needs something a person can tell apart.
  assert.equal(subjectOptionLabel("asset", { id: "abcdef12345" }), "Untitled (abcdef12)");
  // A name wins over make/model when both exist (a person named it).
  assert.equal(subjectOptionLabel("vehicle", { id: "v1", name: "The wagon", make: "Subaru" }), "The wagon");
});

test("subjectPatch sends a move, and nothing when nothing changed", () => {
  // The form starts from initialSubject(file); a change is measured against
  // THAT, not against the row, so a document whose stored kind the picker
  // cannot show is never silently moved by an unrelated edit.
  const start = { kind: "vehicle", id: "v1" };

  assert.deepEqual(subjectPatch(start, { kind: "vehicle", id: "v2" }), {
    entity_type: "vehicle",
    entity_id: "v2",
  });

  // From the family to a record.
  const family = { kind: "household", id: "h1" };
  assert.deepEqual(subjectPatch(family, { kind: "pet", id: "p1" }), { entity_type: "pet", entity_id: "p1" });

  // Back to the family.
  assert.deepEqual(subjectPatch(start, { kind: "household", id: "h1" }), { entity_type: "household", entity_id: "h1" });

  // Unchanged: no request, no "Saved" with nothing saved.
  assert.equal(subjectPatch(start, { kind: "vehicle", id: "v1" }), null);
  assert.equal(subjectPatch(start, { kind: "vehicle", id: "  " }), null);
  assert.equal(subjectPatch(start, { kind: "vehicle", id: " v1 " }), null, "trim is not a move");
});

test("a row whose kind the picker cannot show is not reported as family-level", () => {
  // A document attached to a credential: `secret` is deliberately not a
  // subject this build offers (#4689 hides it from viewers). The form must not
  // claim it is family-level, and must not move it on an unrelated Save.
  assert.equal(storedSubjectIsOffered({ entity_type: "secret" }), false);
  assert.equal(storedSubjectIsOffered({ entity_type: "vehicle" }), true);

  const initial = initialSubject({ entity_type: "secret", entity_id: "s1", household_id: "h1" });
  assert.deepEqual(initial, { kind: "household", id: "h1" }, "the picker starts on the family it can show");
  // The comparison that matters: the unchanged form reports NO move, even
  // though the row's stored kind differs from the initial choice.
  assert.equal(subjectPatch(initial, { ...initial }), null);
});

test("initialSubject seeds a real subject, and the family's own id for a family doc", () => {
  assert.deepEqual(initialSubject({ entity_type: "vehicle", entity_id: "v1", household_id: "h1" }), {
    kind: "vehicle",
    id: "v1",
  });
  assert.deepEqual(initialSubject({ entity_type: "household", entity_id: "h1", household_id: "h1" }), {
    kind: "household",
    id: "h1",
  });
  // entity_type "household" with a stale entity_id still means this family.
  assert.deepEqual(initialSubject({ entity_type: "household", entity_id: "old", household_id: "h1" }), {
    kind: "household",
    id: "h1",
  });
});
