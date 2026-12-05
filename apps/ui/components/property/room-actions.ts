/**
 * The room sheet's two pure decisions (#6025), kept out of the component so
 * `node --test` can cover them: what a room delete does to the things in it,
 * and which rooms a thing can be moved to.
 *
 * The delete sentence is the honest one the schema gives: assets.room_id is
 * ON DELETE SET NULL (migrations/038_domain_model_v2_add.up.sql) and
 * assets_derive_property() only rewrites property_id while room_id is set, so
 * every thing in a deleted room stays in the property and shows up under
 * "Not in a room" — it is never deleted with the room.
 */

import type { TreeRoom } from "./property-tree";

/** "1 thing" / "3 things" — the same words the rest of the page uses. */
export function thingsWord(count: number): string {
  return `${count} ${count === 1 ? "thing" : "things"}`;
}

/**
 * What the confirm step must say before a room is deleted. It never claims
 * less than happens: with things in the room it says they are kept and where
 * they go; an empty room says only the room goes.
 */
export function roomDeleteWarning(count: number, roomName: string): string {
  if (count > 0) {
    return `The ${thingsWord(count)} in ${roomName} are kept and stay with this property, under "Not in a room". Nothing is deleted but the room itself.`;
  }
  return `${roomName} has no things in it, so only the room is deleted.`;
}

/** One choice in the move select. `""` is the API's "not in a room". */
export interface MoveTarget {
  value: string;
  label: string;
}

/**
 * Where a thing currently in `currentRoomId` can be moved: every OTHER room of
 * the property, plus "Not in a room" (room_id "", which clears it). The
 * current room is left out — moving a thing to where it already is is not an
 * action — and so is any room not in this property's list, so a bad FK can
 * never offer a stranger's room.
 */
export function moveTargets(rooms: TreeRoom[], currentRoomId: string): MoveTarget[] {
  return [
    { value: "", label: "Not in a room (this property)" },
    ...rooms.filter((r) => r.id !== currentRoomId).map((r) => ({ value: r.id, label: r.name })),
  ];
}
