// Run: npm test (node --test; Node >= 23.6 strips TypeScript types natively).
//
// The maintenance task detail page's rules (#6035), pinned at the unit level:
//  1. A task's subject is read from its typed columns in the one order the DB
//     allows (vehicle, then asset, then property, else the family's).
//  2. The asset picker offers EVERY asset, the task's own property first —
//     grouping, never filtering (the war-game task had no asset because there
//     was nothing to pick).
//  3. An edit at most sends what the API can act on: a name is always sent, a
//     text column is sent only when it is non-empty AND changed (the API cannot
//     clear description/notes/due_date — nil means "leave alone"), and the
//     subject sends exactly one of asset/vehicle/property or the empty-string
//     clear the handler documents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assetChoices, assetLabel, dayValue, editBody, subjectOf, vehicleName } from "./model.ts";

const task = (over = {}) => ({
  id: "t1",
  name: "Replace HVAC filter",
  status: "pending",
  schedule_id: "s1",
  property_id: "p1",
  asset_id: null,
  vehicle_id: null,
  description: "Recurring every 90 days",
  notes: null,
  due_date: "2026-12-10T00:00:00Z",
  cost: null,
  vendor_id: null,
  ...over,
});

const blank = (over = {}) => ({
  name: "Replace HVAC filter",
  description: "",
  notes: "",
  dueDate: "",
  subject: { kind: "family" },
  ...over,
});

test("subjectOf: whichever typed column is set, vehicle first", () => {
  assert.deepEqual(subjectOf({}), { kind: "family" });
  assert.deepEqual(subjectOf({ property_id: "p1" }), { kind: "property", id: "p1" });
  assert.deepEqual(subjectOf({ property_id: "p1", asset_id: "a1" }), { kind: "asset", id: "a1" });
  assert.deepEqual(subjectOf({ asset_id: "a1", vehicle_id: "v1" }), { kind: "vehicle", id: "v1" });
});

test("assetChoices: the task's own property first, every asset still offered", () => {
  const assets = [
    { id: "a1", name: "Washer", property_id: "p1" },
    { id: "a2", name: "Water heater", property_id: "p2" },
    { id: "a3", name: "Furnace", property_id: "p1" },
    { id: "a4", name: "Ladder", property_id: null },
  ];
  assert.deepEqual(
    assetChoices(assets, "p1").map((a) => a.id),
    ["a1", "a3", "a2", "a4"],
  );
  // A family-level task (no property) keeps the API order as it is.
  assert.deepEqual(
    assetChoices(assets, null).map((a) => a.id),
    ["a1", "a2", "a3", "a4"],
  );
});

test("assetLabel: names the room, or the other house, only when there is one", () => {
  assert.equal(assetLabel({ id: "a1", name: "Furnace" }, "p1"), "Furnace");
  assert.equal(assetLabel({ id: "a1", name: "Furnace", room_name: "Basement" }, "p1"), "Furnace — Basement");
  assert.equal(
    assetLabel({ id: "a2", name: "Water heater", property_id: "p2", property_name: "Cabin" }, "p1"),
    "Water heater — Cabin",
  );
  // Same property: no need to repeat the house it is already in.
  assert.equal(assetLabel({ id: "a1", name: "Washer", property_id: "p1", property_name: "Maple" }, "p1"), "Washer");
});

test("vehicleName: year, make and model, or a word", () => {
  assert.equal(vehicleName({ year: 2019, make: "Honda", model: "Odyssey EX-L" }), "2019 Honda Odyssey EX-L");
  assert.equal(vehicleName({ make: "Honda" }), "Honda");
  assert.equal(vehicleName({}), "Vehicle");
});

test("dayValue: a date input wants YYYY-MM-DD, and nothing is empty", () => {
  assert.equal(dayValue("2026-12-10T00:00:00Z"), "2026-12-10");
  assert.equal(dayValue("2026-12-10"), "2026-12-10");
  assert.equal(dayValue(null), "");
  assert.equal(dayValue(undefined), "");
});

test("editBody: an untouched form sends the name and the task's own subject, nothing else", () => {
  const t = task();
  const body = editBody(t, blank({ dueDate: "2026-12-10", description: "Recurring every 90 days" }));
  assert.equal(body.name, "Replace HVAC filter");
  assert.equal(body.due_date, "2026-12-10");
  // Unchanged text is not resent (the API could not clear it, so resending is noise).
  assert.equal("description" in body, false);
  assert.equal("notes" in body, false);
  // The subject the task already has: an empty form means "the family's",
  // so the property it currently has is cleared (empty string).
  assert.equal(body.property_id, "");
  assert.equal("asset_id" in body, false);
  assert.equal("vehicle_id" in body, false);
});

test("editBody: picking an asset sends asset_id and clears the property (the DB derives it)", () => {
  const body = editBody(task(), blank({ subject: { kind: "asset", id: "a9" } }));
  assert.equal(body.asset_id, "a9");
  assert.equal(body.property_id, "", "the old property must not fight the derived one");
});

test("editBody: keeping the task's own asset sends asset_id and no empty property", () => {
  const body = editBody(task({ property_id: null, asset_id: "a1" }), blank({ subject: { kind: "asset", id: "a1" } }));
  assert.equal(body.asset_id, "a1");
  // property_id is null on the task and the DB derives it from the asset: sending
  // "" here would race the trigger.
  assert.equal("property_id" in body, false);
});

test("editBody: a vehicle excludes the other two, and the family's clears all three", () => {
  const v = editBody(task({ asset_id: "a1" }), blank({ subject: { kind: "vehicle", id: "v1" } }));
  assert.equal(v.vehicle_id, "v1");
  assert.equal(v.asset_id, "", "a vehicle excludes the asset it had");
  assert.equal(v.property_id, "", "and the property too");

  // The family's: the property it had is cleared; columns that were already
  // null are not sent at all (nothing to clear, and "" would be noise).
  const fam = editBody(task(), blank());
  assert.equal(fam.property_id, "");
  assert.equal("asset_id" in fam, false);
  assert.equal("vehicle_id" in fam, false);
});

test("editBody: a changed description is sent, an emptied one is not", () => {
  const changed = editBody(task({ description: "old" }), blank({ description: "new" }));
  assert.equal(changed.description, "new");
  // Empty: nothing to send. The API cannot clear it, so "" would look saved.
  const cleared = editBody(task({ description: "old" }), blank({ description: "" }));
  assert.equal("description" in cleared, false);
  const ws = editBody(task({ description: "old" }), blank({ description: "   " }));
  assert.equal("description" in ws, false);
});

test("editBody: a cleared due date is not sent (the API would ignore it)", () => {
  const body = editBody(task(), blank({ dueDate: "" }));
  assert.equal("due_date" in body, false);
});

test("editBody: cost is never sent from this page (maintenance is not a money surface)", () => {
  const body = editBody(task(), blank());
  assert.equal("cost" in body, false);
});
