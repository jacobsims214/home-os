/**
 * The room sheet's two decisions (#6025). The delete sentence is the one the
 * schema promises — a room's things are kept and stay in the property under
 * "Not in a room" (038: assets.room_id ON DELETE SET NULL, and
 * assets_derive_property() leaves property_id alone once room_id is null) —
 * so it is asserted here, next to moveTargets, before any browser sees it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { moveTargets, roomDeleteWarning, thingsWord } from "./room-actions.ts";

const rooms = [
  { id: "r-kitchen", name: "Kitchen" },
  { id: "r-hall", name: "Hall" },
  { id: "r-basement", name: "Basement" },
];

test("the delete warning says the things are kept, and where they go", () => {
  const said = roomDeleteWarning(3, "Kitchen");
  assert.match(said, /3 things/);
  assert.match(said, /kept/);
  // The property is named as where they end up; "Not in a room" is the card
  // the page shows them under, so the sentence has to say that too.
  assert.match(said, /this property/);
  assert.match(said, /Not in a room/);
  assert.doesNotMatch(said, /deleted with the room/i);
});

test("an empty room's warning promises only the room", () => {
  const said = roomDeleteWarning(0, "Attic");
  assert.match(said, /no things in it/);
  assert.match(said, /only the room is deleted/);
});

test("one thing is not '1 things'", () => {
  assert.equal(thingsWord(1), "1 thing");
  assert.equal(thingsWord(0), "0 things");
  assert.equal(thingsWord(2), "2 things");
});

test("move targets are the other rooms plus 'not in a room'", () => {
  const targets = moveTargets(rooms, "r-kitchen");
  assert.deepEqual(
    targets.map((t) => t.value),
    ["", "r-hall", "r-basement"],
  );
  assert.equal(targets[0].label, "Not in a room (this property)");
  assert.equal(targets[1].label, "Hall");
});

test("a thing is never offered the room it is already in", () => {
  for (const current of rooms.map((r) => r.id)) {
    const values = moveTargets(rooms, current).map((t) => t.value);
    assert.ok(!values.includes(current), `the current room ${current} is not a target`);
  }
});

test("no rooms means only 'not in a room'", () => {
  assert.deepEqual(moveTargets([], "r-kitchen").map((t) => t.value), [""]);
});
