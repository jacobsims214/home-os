/**
 * Pure helpers for the maintenance task detail page (#6035). Kept free of
 * React and of "@/" imports so `node --test` can load it directly (see
 * model.test.mjs), the same split as lib/assets/model.ts.
 *
 * The detail page is the only place a task's fields can be changed apart from
 * the board's status buttons (Snooze, Skip, Done) — before #6035 there was no
 * [id] route, so "Replace HVAC filter" could not even be opened, let alone
 * attached to the furnace it is about (war-game finding: asset_id null on a
 * task whose description said "recurring every 90 days").
 */

export interface MaintenanceTaskLike {
  id: string;
  schedule_id?: string | null;
  property_id?: string | null;
  asset_id?: string | null;
  vehicle_id?: string | null;
  name: string;
  description?: string | null;
  status: "pending" | "in_progress" | "done" | "skipped";
  due_date?: string | null;
  completed_at?: string | null;
  cost?: string | null;
  vendor_id?: string | null;
  notes?: string | null;
}

export interface Option {
  id: string;
  name: string;
}

/** The one thing a task is about, in the order the API's subject rules allow. */
export type Subject = { kind: "vehicle" | "asset" | "property"; id: string } | { kind: "family" };

/**
 * A task's subject from its typed columns. The database keeps at most one of
 * vehicle / (asset > property) (subject.Fields.Apply), so reading them in this
 * order cannot name two things at once.
 */
export function subjectOf(t: Pick<MaintenanceTaskLike, "vehicle_id" | "asset_id" | "property_id">): Subject {
  if (t.vehicle_id) return { kind: "vehicle", id: t.vehicle_id };
  if (t.asset_id) return { kind: "asset", id: t.asset_id };
  if (t.property_id) return { kind: "property", id: t.property_id };
  return { kind: "family" };
}

/**
 * The list to show in an asset picker: every asset in the family, the ones in
 * the task's own property first (that is where the furnace and the filter
 * are), then the rest, each kept in its API order.
 *
 * Grouping, not filtering: a task in the kitchen can be about a water heater in
 * the basement — an empty picker is how the war-game task ended up with no
 * asset at all.
 */
export function assetChoices<T extends Option & { property_id?: string | null }>(
  assets: readonly T[],
  propertyId: string | null | undefined,
): T[] {
  if (!propertyId) return [...assets];
  const here = assets.filter((a) => a.property_id === propertyId);
  const elsewhere = assets.filter((a) => a.property_id !== propertyId);
  return [...here, ...elsewhere];
}

/** "2019 Honda Odyssey EX-L", or "Vehicle" when the API sent no make or model. */
export function vehicleName(v: { year?: number | null; make?: string | null; model?: string | null }): string {
  const s = [v.year ?? "", v.make ?? "", v.model ?? ""].filter(Boolean).join(" ").trim();
  return s || "Vehicle";
}

/** "Furnace — Basement" when the asset is elsewhere, "Furnace" when it is in the task's own property. */
export function assetLabel(a: Option & { property_id?: string | null }, propertyId: string | null | undefined): string {
  const room = (a as { room_name?: string | null }).room_name;
  if (room) return `${a.name} — ${room}`;
  if (propertyId && a.property_id && a.property_id !== propertyId) {
    const place = (a as { property_name?: string | null }).property_name;
    if (place) return `${a.name} — ${place}`;
  }
  return a.name;
}

/** YYYY-MM-DD for a date input from an API timestamp; "" when there is none. */
export function dayValue(iso: string | null | undefined): string {
  if (!iso) return "";
  return iso.slice(0, 10);
}

export interface TaskEditBody {
  [key: string]: unknown;
}

/**
 * The PATCH body for an edit, from the form's strings and the task as loaded.
 *
 * Rules, each a fact about the API (maintenance/handler.go UpdateTask + repo):
 *  - `name` is always sent: repo.UpdateTask skips an empty name, so sending the
 *    current one is how "unchanged" is expressed.
 *  - text fields are only sent when non-empty. The API cannot CLEAR
 *    description / notes / cost / vendor_id (its update struct treats nil as
 *    "leave alone" and "" as "not a change" for every text column), so an empty
 *    box must not be sent as "": it would look saved and change nothing.
 *  - description/notes are only sent when they differ from what was loaded, so
 *    an untouched form never rewrites a field it cannot clear.
 *  - due_date is sent as YYYY-MM-DD when set; it is NOT sent when cleared,
 *    because the same nil-means-unchanged rule applies. The page says so.
 *  - `cost` is never sent: maintenance is not a money surface (KB
 *    ui/maintenance-page.md), so the page has no cost field at all.
 *  - the subject: choosing an asset sends asset_id and NO property_id (the
 *    database derives the property from the asset); choosing a vehicle sends
 *    vehicle_id; choosing "the family's" sends empty property_id, asset_id and
 *    vehicle_id, which subject.Fields.Apply reads as "clear".
 */
export function editBody(
  task: MaintenanceTaskLike,
  form: {
    name: string;
    description: string;
    notes: string;
    dueDate: string;
    subject: { kind: "vehicle" | "asset" | "property" | "family"; id?: string };
  },
): TaskEditBody {
  const body: TaskEditBody = { name: form.name.trim() };

  const desc = form.description;
  if (desc.trim() && desc !== (task.description ?? "")) body.description = desc;
  const notes = form.notes;
  if (notes.trim() && notes !== (task.notes ?? "")) body.notes = notes;
  const due = form.dueDate.trim();
  if (due) body.due_date = due.slice(0, 10);

  const assetId = form.subject.kind === "asset" ? form.subject.id : undefined;
  const vehicleId = form.subject.kind === "vehicle" ? form.subject.id : undefined;
  const propertyId = form.subject.kind === "property" ? form.subject.id : undefined;
  // Only the chosen kind is sent with a value; the others still go as "" when
  // the task currently HAS one, because "" is how subject.Fields.Apply clears a
  // column. Sending "" for a column that is already null is noise (and a
  // property cleared under an asset would be re-derived by the database).
  if (assetId) body.asset_id = assetId;
  if (vehicleId) body.vehicle_id = vehicleId;
  if (propertyId) body.property_id = propertyId;
  if (!assetId && task.asset_id) body.asset_id = "";
  if (!vehicleId && task.vehicle_id) body.vehicle_id = "";
  if (!propertyId && task.property_id) body.property_id = "";
  // A family-level task with a property must lose it, so the empty string is
  // the whole point of the request there.

  return body;
}

/** True when the body carries nothing but the name and the subject the task already has. */
export function subjectChanged(task: MaintenanceTaskLike, body: TaskEditBody): boolean {
  const cur = subjectOf(task);
  const next =
    (body.asset_id as string | undefined) && body.asset_id !== ""
      ? "asset"
      : (body.vehicle_id as string | undefined) && body.vehicle_id !== ""
        ? "vehicle"
        : (body.property_id as string | undefined) && body.property_id !== ""
          ? "property"
          : "family";
  if (next === "family") return cur.kind !== "family";
  if (cur.kind !== next) return true;
  return (body[`${next}_id`] as string) !== (task as unknown as Record<string, string | null>)[`${next}_id`];
}
