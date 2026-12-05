/**
 * "What is this document filed against, and what can it be moved to?" (#6044)
 *
 * `files.entity_type` + `files.entity_id` is the ONE record a document belongs
 * to. It is written at upload (POST /files/upload, which defaults it to
 * ("household", this family)) and, since #6044, can be MOVED by
 * PATCH /files/{id} with an `entity_type` + `entity_id` pair. Before that the
 * subject was write-once through the API: the handler's request struct had no
 * such field, so a receipt filed against the wrong car could only be
 * re-uploaded. The MCP's `document_update about_type/about_id` could already
 * move one (apps/mcp/internal/file/update.go) — the family could not.
 *
 * The pair is all-or-nothing: both columns are NOT NULL (migration 056), so
 * there is no "no subject" to move a document to. A document is always filed
 * against something; "the whole family" is the `household` kind, which is a
 * real subject, not the absence of one.
 *
 * SUBJECT_KINDS mirrors the API's SubjectKinds (apps/api/internal/file/
 * model.go) exactly. It is deliberately narrower than the database's
 * entity_kind domain:
 *   - `secret` is not here: a document moved onto a credential disappears for
 *     housemates who cannot read secrets (#4689, #4775). The API refuses it.
 *   - `file` and `note` are not here: a document filed against another document
 *     is a LINK, which is `document_links`' job (a separate object).
 *   - kinds with no page (budget, list, recipe, meal_plan, guide, calendar,
 *     calendar_event, document_link, maintenance_schedule) are not here: a
 *     document filed against one has nowhere to be seen, so the family could
 *     not find it again.
 * Plain data and functions only, so `npm test` covers the rules.
 */

import type { FileRecord } from "@/lib/types/api";

/** A kind a document can be filed against. Mirrors the API's SubjectKinds. */
export type SubjectKind =
  | "household"
  | "property"
  | "room"
  | "asset"
  | "vehicle"
  | "pet"
  | "vendor"
  | "bill"
  | "loan"
  | "maintenance_task"
  | "person";

/**
 * The kinds in the order the picker offers them: the family first (the most
 * common correction — a document that should not have been filed against
 * anything in particular), then the things a person actually files paperwork
 * against, then the rest.
 *
 * `room` is NOT offered. The API accepts it, but a room can only be listed
 * through its property (/api/v1/properties/{id}/rooms), so offering it here
 * would open a picker with no way to fill it. A document filed against a room
 * by the agent still displays correctly: `entityNoun("room")` names it and the
 * Details row says "Room".
 */
export const SUBJECT_KINDS: readonly SubjectKind[] = [
  "household",
  "property",
  "vehicle",
  "asset",
  "pet",
  "bill",
  "loan",
  "vendor",
  "maintenance_task",
  "person",
] as const;

/** The picker's label for a kind. */
export const SUBJECT_KIND_LABELS: Record<SubjectKind, string> = {
  household: "The whole family",
  property: "Property",
  vehicle: "Vehicle",
  asset: "Thing",
  pet: "Pet",
  bill: "Bill",
  loan: "Loan",
  vendor: "Vendor",
  maintenance_task: "Upkeep task",
  person: "Person",
  room: "Room",
};

/** For the "pick a kind, then a record" two-step: what each kind's records are called. */
export const SUBJECT_KIND_NOUNS: Record<SubjectKind, { one: string; many: string }> = {
  household: { one: "family", many: "families" },
  property: { one: "property", many: "properties" },
  vehicle: { one: "vehicle", many: "vehicles" },
  asset: { one: "thing", many: "things" },
  pet: { one: "pet", many: "pets" },
  bill: { one: "bill", many: "bills" },
  loan: { one: "loan", many: "loans" },
  vendor: { one: "vendor", many: "vendors" },
  maintenance_task: { one: "upkeep task", many: "upkeep tasks" },
  person: { one: "person", many: "people" },
  room: { one: "room", many: "rooms" },
};

/** The endpoint a kind's records come from, or null when the family IS the record. */
export const SUBJECT_KIND_ENDPOINTS: Record<SubjectKind, string | null> = {
  household: null,
  property: "/api/v1/properties",
  vehicle: "/api/v1/vehicles",
  asset: "/api/v1/assets",
  pet: "/api/v1/pets",
  bill: "/api/v1/bills",
  loan: "/api/v1/loans",
  vendor: "/api/v1/vendors",
  maintenance_task: "/api/v1/maintenance/tasks",
  person: "/api/v1/people",
  // Not offered by the picker: rooms are listed under their property, which
  // needs a property chosen first. The API accepts a room subject; only this
  // dialog does not collect one.
  room: null,
};

/** Is this a kind a document may be filed against (the API will accept it)? */
export function isSubjectKind(kind: string | null | undefined): kind is SubjectKind {
  return !!kind && (SUBJECT_KINDS as readonly string[]).includes(kind);
}

/** The kind a file row is currently filed against, or null when the row is old/odd. */
export function subjectKindOf(file: Pick<FileRecord, "entity_type">): SubjectKind | null {
  return isSubjectKind(file.entity_type) ? file.entity_type : null;
}

/**
 * The label for a record in a picker or a confirmation line. Vehicles have no
 * `name`: their label is year/make/model, the same rule the upkeep screen uses
 * (components/maintenance/MaintenanceKanban.tsx). A row with none of those
 * still needs a label a person can recognize, so the id's last segment is
 * better than a blank line.
 */
export function subjectOptionLabel(
  kind: SubjectKind,
  row: { id: string; name?: string | null; year?: number | null; make?: string | null; model?: string | null },
): string {
  if (row.name && row.name.trim()) return row.name.trim();
  if (kind === "vehicle") {
    const label = [row.year, row.make, row.model].filter(Boolean).join(" ").trim();
    if (label) return label;
  }
  return `Untitled (${row.id.slice(0, 8)})`;
}

/**
 * The choice a file row's stored subject represents, in the picker's terms.
 *
 * A row whose kind this build does not offer (a `secret`-linked file, or a kind
 * added after this build) cannot be shown as itself, so the picker starts on
 * the family. `storedSubjectIsOffered` is what tells the form to say so in
 * words rather than claiming the document is family-level.
 */
export function initialSubject(file: Pick<FileRecord, "entity_type" | "entity_id" | "household_id">): {
  kind: SubjectKind;
  id: string;
} {
  const kind = subjectKindOf(file);
  // A household subject's id IS the household, and there is only ever one.
  if (!kind || kind === "household") return { kind: "household", id: file.household_id };
  return { kind, id: file.entity_id ?? "" };
}

/**
 * False when the row's stored kind is not one this build offers. The edit sheet
 * says so in words instead of showing "The whole family" for a file that is
 * not family-level.
 */
export function storedSubjectIsOffered(file: Pick<FileRecord, "entity_type">): boolean {
  return subjectKindOf(file) != null;
}

/**
 * A PATCH body that moves a document, or null when the choice is unchanged.
 *
 * `initial` is the choice the form STARTED with (initialSubject(file)), not the
 * file row directly: for a document whose stored kind this build cannot show
 * (a `secret`-linked file) the row and the picker's initial state differ, and
 * comparing against the row would read that difference as a move to the family
 * — silently un-hiding the document from housemates. Comparing two choices
 * can only report a change a person actually made.
 */
export function subjectPatch(
  initial: { kind: SubjectKind; id: string },
  next: { kind: SubjectKind; id: string },
): { entity_type: string; entity_id: string } | null {
  const id = next.id.trim();
  if (!id) return null;
  if (initial.kind === next.kind && initial.id.trim() === id) return null;
  return { entity_type: next.kind, entity_id: id };
}
