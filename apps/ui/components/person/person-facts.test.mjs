// Run: npm test (node --test strips the TypeScript types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountLabel,
  allergyEntries,
  allergyNote,
  allergySummary,
  bareAllergen,
  isAccount,
  isSelfPerson,
  bornValue,
  initials,
  personCreateBody,
  personDeleteWarning,
  personEditBody,
  personSubtitle,
  preferenceCategory,
  preferenceGroups,
  relationLabel,
  schoolValue,
  splitAllergies,
} from "./person-facts.ts";

/**
 * THE ONE THE MANAGER NOTE ASKS FOR (#4565): an edit that leaves `allergies`
 * out of the PUT clears them on the server, so the body builder must always
 * carry the current list. Renaming a person must not touch their allergies.
 */
test("editing a name keeps the person's allergies in the PUT body", () => {
  const body = personEditBody(
    {
      display_name: "Nora Sims",
      relationship: "daughter",
      birthdate: "2012-03-04",
      school: "Springfield Elementary",
      grade: "8th",
      notes: "",
    },
    ["peanuts (carries an EpiPen)", "tree nuts"],
  );
  assert.deepEqual(body.allergies, ["peanuts (carries an EpiPen)", "tree nuts"]);
  assert.equal(body.display_name, "Nora Sims");
  assert.equal(body.grade, "8th");
});

test("the edit body never omits allergies, even when the person has none", () => {
  const body = personEditBody({ display_name: "Ola" }, []);
  assert.ok(Object.prototype.hasOwnProperty.call(body, "allergies"), "allergies is always a key");
  assert.deepEqual(body.allergies, []);
});

test("blank text fields clear to null; a timestamp birthdate sends its date part", () => {
  const body = personEditBody(
    { display_name: "  Ola  ", relationship: " ", birthdate: "2012-03-04T00:00:00Z", school: "", grade: "", notes: " " },
    ["kiwi"],
  );
  assert.equal(body.display_name, "Ola");
  assert.equal(body.relationship, null);
  assert.equal(body.birthdate, "2012-03-04");
  assert.equal(body.school, null);
  assert.equal(body.grade, null);
  assert.equal(body.notes, null);
  // An unreadable date is not sent as itself (the API would 400 on it).
  assert.equal(personEditBody({ display_name: "Ola", birthdate: "March 4" }, []).birthdate, null);
});

test("a create body has the same shape as an edit body", () => {
  const values = { display_name: "Theo", relationship: "son", birthdate: "", school: "", grade: "", notes: "" };
  assert.deepEqual(personCreateBody(values, ["strawberries"]), personEditBody(values, ["strawberries"]));
});

test("an allergy with a note splits into the bare allergen and the note", () => {
  assert.equal(bareAllergen("peanuts (carries an EpiPen)"), "peanuts");
  assert.equal(allergyNote("peanuts (carries an EpiPen)"), "carries an EpiPen");
  assert.equal(bareAllergen("tree nuts"), "tree nuts");
  assert.equal(allergyNote("tree nuts"), "");
});

test("the list line names every allergen and stays empty with none saved", () => {
  assert.equal(allergySummary({ allergies: ["peanuts (EpiPen)", "tree nuts"] }), "Allergic to peanuts, tree nuts");
  assert.equal(allergySummary({ allergies: [] }), "");
  assert.equal(allergySummary({}), "");
  assert.deepEqual(allergyEntries({ allergies: [" peanuts ", "", "  "] }), ["peanuts"]);
});

test("typed allergies are trimmed, deduped case-insensitively and keep their first spelling", () => {
  assert.deepEqual(splitAllergies("peanuts\nTree nuts, peanuts\n\n  kiwi  "), ["peanuts", "Tree nuts", "kiwi"]);
  assert.deepEqual(splitAllergies(null), []);
});

test("a person reads as relationship and age, or just what is known", () => {
  const nora = { id: "p1", display_name: "Nora Sims", relationship: "daughter", birthdate: "2012-03-04", allergies: [] };
  assert.equal(personSubtitle(nora, "2026-11-18"), "Daughter · 14");
  // Before the household's today is known the age is absent, never guessed.
  assert.equal(personSubtitle(nora, null), "Daughter");
  assert.equal(personSubtitle({ ...nora, relationship: null, birthdate: null }, "2026-11-18"), "");
  assert.equal(relationLabel("  "), "");
});

test("a birthday is read by its own parts and an age only with a today", () => {
  const nora = { id: "p1", display_name: "Nora", birthdate: "2012-03-04" };
  assert.equal(bornValue(nora, "2026-11-18"), "March 4, 2012 (14 years old)");
  assert.equal(bornValue(nora, null), "March 4, 2012");
  assert.equal(bornValue({ id: "p2", display_name: "Ola", birthdate: null }, "2026-11-18"), "\u2014");
});

test("school and grade share one line, and neither invents a value", () => {
  assert.equal(schoolValue({ school: "Springfield Elementary", grade: "4th" }), "Springfield Elementary · 4th");
  assert.equal(schoolValue({ school: "Springfield Elementary", grade: null }), "Springfield Elementary");
  assert.equal(schoolValue({ school: null, grade: null }), "");
});

test("initials are two letters, never a made-up name", () => {
  assert.equal(initials("Nora Sims"), "NS");
  assert.equal(initials("Nora"), "NO");
  assert.equal(initials("  "), "?");
  assert.equal(initials("Mary Jane Watson"), "MW");
});

test("preferences group by kind in a fixed order and drop empty kinds", () => {
  const groups = preferenceGroups([
    { id: "1", kind: "dietary", category: "general", value: "vegetarian" },
    { id: "2", kind: "like", category: "food", value: "pizza" },
    { id: "3", kind: "like", category: "general", value: "dinosaurs" },
  ]);
  assert.deepEqual(groups.map((g) => g.kind), ["like", "dietary"]);
  assert.deepEqual(groups[0].items.map((i) => i.value), ["pizza", "dinosaurs"]);
  assert.deepEqual(preferenceGroups([]), []);
  assert.deepEqual(preferenceGroups(null), []);
});

test("a preference category reads only when it is not the default", () => {
  assert.equal(preferenceCategory("food"), "food");
  assert.equal(preferenceCategory("GENERAL"), "");
  assert.equal(preferenceCategory(null), "");
});

/**
 * #5696: who is a sign-in account and who is a record. The distinction is a
 * real household difference (a parent with a role in Members vs a 9-year-old
 * with an allergy), and the UI must not infer it from relationship or age.
 */
test("isAccount reads the API's has_login, not the relationship", () => {
  // The API's own answer wins, in both directions.
  assert.equal(isAccount({ has_login: true, user_id: "u-1" }), true);
  assert.equal(isAccount({ has_login: false, user_id: null }), false);
  // A relationship is never evidence: an adult grandmother may have no login.
  assert.equal(isAccount({ has_login: false, user_id: null, relationship: "grandmother" }), false);
  // Older callers that hold a person row without the flag fall back to user_id,
  // which is the same FK the API derives has_login from.
  assert.equal(isAccount({ user_id: "u-2" }), true);
  assert.equal(isAccount({ user_id: null }), false);
  assert.equal(isAccount({}), false);
});

test("accountLabel says the two words the list badges use", () => {
  assert.equal(accountLabel({ has_login: true }), "Signs in");
  assert.equal(accountLabel({ has_login: false }), "No login");
});

/**
 * #6030 — the person's colour and the delete sentence, the two things this
 * ticket added to a page whose create/edit/delete already worked.
 */

/**
 * WHO MAY RECOLOUR. The self half of #4821's rule is decided here, and it must
 * be a link comparison: a person with no login (user_id NULL — a child, a
 * grandparent, the nanny) is NEVER "you", so a family_member gets no picker on
 * a child's page. A name or a relationship is never evidence.
 */
test("isSelfPerson compares the user link, and a person with no login is never you", () => {
  assert.equal(isSelfPerson({ user_id: "u-1" }, "u-1"), true);
  assert.equal(isSelfPerson({ user_id: "u-1" }, "u-2"), false);
  // The child case this ticket is about: no login, so never self.
  assert.equal(isSelfPerson({ user_id: null }, "u-1"), false);
  assert.equal(isSelfPerson({ user_id: null }, null), false);
  assert.equal(isSelfPerson({}, "u-1"), false);
  // A viewer id we do not have yet is not a match (fail closed, no picker).
  assert.equal(isSelfPerson({ user_id: "u-1" }, undefined), false);
  assert.equal(isSelfPerson({ user_id: "u-1" }, ""), false);
});

/**
 * THE DELETE SENTENCE, against the schema. person_reference_counts (063) counts
 * five things; what actually happens to each is decided by an FK or a trigger:
 *   the counts -> documents, list items, meal ratings, events: KEPT, unlinked;
 *   notes: DELETED (rehome_entity_refs, 070);
 *   plus two the counts never mention: preferences (CASCADE, 041) and the
 *   document_links about them (070 deletes those WITHOUT counting them).
 */
test("the delete sentence says what is DELETED, not just what is counted", () => {
  const warning = personDeleteWarning({
    notes: 2,
    documents: 1,
    list_items: 1,
    meal_ratings: 0,
    events: 1,
  });
  // The notes are the counted thing that is lost, and they carry their number.
  assert.match(warning, /Deleted with them: 2 notes about them/);
  // The two losses the API's counts do NOT report, so the UI must name them.
  assert.match(warning, /their preferences/);
  assert.match(warning, /any links filed about them/);
  // The counted things that SURVIVE, each with its number.
  assert.match(warning, /Kept in the household, just unlinked from them: 1 document, 1 list item and 1 event\./);
  // It never claims the records are gone when the schema keeps them.
  assert.doesNotMatch(warning, /1 document is deleted/i);
  assert.doesNotMatch(warning, /1 list item is deleted/i);
  assert.doesNotMatch(warning, /1 event is deleted/i);
});

test("nothing attached still says preferences and links go", () => {
  const warning = personDeleteWarning({ notes: 0, documents: 0, list_items: 0, meal_ratings: 0, events: 0 });
  // No notes to name, but the other two losses are unconditional.
  assert.match(warning, /^Deleted with them: their preferences and any links filed about them\./);
  assert.match(warning, /Nothing else in this household is touched\./);
  assert.doesNotMatch(warning, /\d+ notes?/);
});

test("every counted reference appears with the right singular or plural", () => {
  const one = personDeleteWarning({ notes: 1, documents: 1, list_items: 1, meal_ratings: 1, events: 1 });
  assert.match(one, /1 note about them/);
  assert.match(one, /1 meal rating/);
  assert.doesNotMatch(one, /1 notes/);
  assert.doesNotMatch(one, /1 meal ratings/);

  const many = personDeleteWarning({ notes: 3, documents: 2, list_items: 4, meal_ratings: 5, events: 6 });
  assert.match(many, /3 notes about them/);
  assert.match(many, /2 documents, 4 list items, 5 meal ratings/);
  assert.match(many, /and 6 events\./);
});
