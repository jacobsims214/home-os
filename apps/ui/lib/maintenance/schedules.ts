/**
 * Pure helpers for recurring maintenance schedules (#6036).
 *
 * Kept free of React and of "@/" imports so `node --test` can load it directly
 * (see schedules.test.mjs), the same split as lib/assets/model.ts.
 *
 * THE SHAPE OF A SCHEDULE
 * `maintenance_schedules` (migration 008) stores a cadence as an RRULE string
 * and NO date. The dates a family sees are the tasks the cadence produces:
 * each carries `schedule_id` and its own `due_date`. So:
 *  - "cadence" is the rrule — the only field that says how often this repeats;
 *  - "next due" is derived, the earliest due date among the schedule's open
 *    tasks (`scheduleResponse.next_due`, computed in the API);
 *  - the subject is one of property / asset / vehicle, the same one-subject
 *    rule every other row follows.
 *
 * WHY A PRESET LIST AND A CUSTOM BOX
 * The cadences a household actually has are a handful — filters every 90 days,
 * the boiler yearly, gutters twice a year. A free-text RRULE is correct and
 * unusable, so the common ones are presets and anything else is edited as the
 * raw rule the API stores. nextDue() in apps/mcp accepts
 * FREQ=DAILY|WEEKLY|MONTHLY|YEARLY with INTERVAL and nothing else, so the
 * presets stay inside that set and the custom box warns when a rule falls
 * outside it (the task still saves; it just will not auto-repeat).
 */

export interface MaintenanceSchedule {
  id: string;
  household_id: string;
  property_id?: string | null;
  asset_id?: string | null;
  vehicle_id?: string | null;
  name: string;
  description?: string | null;
  rrule: string;
  estimated_cost?: string | null;
  vendor_id?: string | null;
  /** YYYY-MM-DD, derived: the earliest due date among this schedule's open tasks. */
  next_due?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Cadence {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
}

export const FREQUENCIES = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const;

const UNIT: Record<Cadence["freq"], [string, string]> = {
  DAILY: ["day", "days"],
  WEEKLY: ["week", "weeks"],
  MONTHLY: ["month", "months"],
  YEARLY: ["year", "years"],
};

/**
 * The presets the edit form offers, each with the rrule it writes. The value is
 * the rrule itself so the form needs no second mapping and a custom rule simply
 * matches none of them (the form then switches to the box).
 */
export const CADENCE_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "FREQ=WEEKLY;INTERVAL=1", label: "Every week" },
  { value: "FREQ=WEEKLY;INTERVAL=2", label: "Every 2 weeks" },
  { value: "FREQ=MONTHLY;INTERVAL=1", label: "Every month" },
  { value: "FREQ=MONTHLY;INTERVAL=3", label: "Every 3 months" },
  { value: "FREQ=MONTHLY;INTERVAL=6", label: "Every 6 months" },
  { value: "FREQ=YEARLY;INTERVAL=1", label: "Every year" },
];

/**
 * Parse a stored rrule into a frequency and interval, or null when it is not
 * the simple "every N units" shape the app can both show and auto-repeat.
 * Case-insensitive, tolerates a "RRULE:" prefix and a trailing ";".
 */
export function parseCadence(rrule: string | null | undefined): Cadence | null {
  if (!rrule) return null;
  const body = rrule.trim().replace(/^RRULE:/i, "").replace(/;$/, "");
  if (!body) return null;

  let freq: string | null = null;
  let interval = 1;
  for (const part of body.split(";")) {
    const [rawK, rawV = ""] = part.split("=");
    const k = rawK.trim().toUpperCase();
    const v = rawV.trim().toUpperCase();
    if (k === "FREQ") {
      freq = v;
    } else if (k === "INTERVAL") {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 1000) return null;
      interval = n;
    } else if (k === "WKST" || k === "") {
      continue;
    } else {
      // BYDAY, COUNT, UNTIL...: not something "every N units" can honour, and
      // nextDue() refuses it too. Show the rule raw rather than lie about it.
      return null;
    }
  }
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return null;
  return { freq, interval };
}

/** "Every 3 months", "Every week", "Every 90 days" — or the raw rule when it is not simple. */
export function describeCadence(rrule: string | null | undefined): string {
  const c = parseCadence(rrule);
  if (!c) return rrule?.trim() || "No cadence";
  const [one, many] = UNIT[c.freq];
  if (c.interval === 1) {
    return { DAILY: "Every day", WEEKLY: "Every week", MONTHLY: "Every month", YEARLY: "Every year" }[c.freq];
  }
  return `Every ${c.interval} ${many || one}`;
}

/**
 * Whether nextDue() will step this rule when a task is completed: a simple
 * every-N-units rule. Anything else still saves; it just produces no next task.
 */
export function repeatsAutomatically(rrule: string | null | undefined): boolean {
  return parseCadence(rrule) !== null;
}

/** What to show where the next date goes: a date, or the honest absence of one. */
export function nextDueLabel(schedule: Pick<MaintenanceSchedule, "next_due">): string {
  return schedule.next_due || "Nothing scheduled";
}

/** Normalise a date input's value to the YYYY-MM-DD the API accepts. */
export function dayValue(v: string | null | undefined): string {
  if (!v) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(v.trim());
  return m ? m[1] : "";
}
