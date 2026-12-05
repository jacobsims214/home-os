/**
 * Unit tests for lib/maintenance/schedules.ts (#6036).
 *
 * Plain node:test, no React and no bundler, the same split as
 * lib/assets/model.test.mjs: the page imports this module directly and these
 * tests import the same bytes.
 *
 * The behaviours that matter are about NOT lying:
 *  - a rule the app cannot step must not be described as if it repeats;
 *  - a schedule with no open task has no next due date, and says so;
 *  - "Every 3 months" is what a family reads, not "FREQ=MONTHLY;INTERVAL=3".
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CADENCE_PRESETS,
  dayValue,
  describeCadence,
  nextDueLabel,
  parseCadence,
  repeatsAutomatically,
} from "./schedules.ts";

test("parseCadence reads FREQ and INTERVAL, defaulting the interval to 1", () => {
  assert.deepEqual(parseCadence("FREQ=MONTHLY;INTERVAL=3"), { freq: "MONTHLY", interval: 3 });
  assert.deepEqual(parseCadence("FREQ=WEEKLY"), { freq: "WEEKLY", interval: 1 });
});

test("parseCadence tolerates the shapes a stored rule arrives in", () => {
  assert.deepEqual(parseCadence("RRULE:freq=monthly;interval=6"), { freq: "MONTHLY", interval: 6 });
  assert.deepEqual(parseCadence("  FREQ=YEARLY;INTERVAL=1;  "), { freq: "YEARLY", interval: 1 });
  // WKST is legal and does not change "every N units".
  assert.deepEqual(parseCadence("FREQ=DAILY;INTERVAL=2;WKST=MO"), { freq: "DAILY", interval: 2 });
});

test("parseCadence returns null for anything nextDue() cannot step", () => {
  // BYDAY/BYMOY/COUNT/UNTIL are refused by apps/mcp nextDue(), so the UI must
  // not present them as a repeating cadence either.
  assert.equal(parseCadence("FREQ=MONTHLY;BYDAY=1MO"), null);
  assert.equal(parseCadence("FREQ=WEEKLY;COUNT=10"), null);
  assert.equal(parseCadence("FREQ=HOURLY;INTERVAL=2"), null);
  assert.equal(parseCadence("FREQ=WEEKLY;INTERVAL=0"), null);
  assert.equal(parseCadence(""), null);
  assert.equal(parseCadence(null), null);
  assert.equal(parseCadence(undefined), null);
});

test("describeCadence says it in words a family reads", () => {
  assert.equal(describeCadence("FREQ=WEEKLY;INTERVAL=1"), "Every week");
  assert.equal(describeCadence("FREQ=MONTHLY;INTERVAL=1"), "Every month");
  assert.equal(describeCadence("FREQ=YEARLY;INTERVAL=1"), "Every year");
  assert.equal(describeCadence("FREQ=MONTHLY;INTERVAL=3"), "Every 3 months");
  assert.equal(describeCadence("FREQ=DAILY;INTERVAL=90"), "Every 90 days");
});

test("describeCadence shows a rule it cannot parse rather than an empty label", () => {
  assert.equal(describeCadence("FREQ=MONTHLY;BYDAY=1MO"), "FREQ=MONTHLY;BYDAY=1MO");
  assert.equal(describeCadence(""), "No cadence");
  assert.equal(describeCadence(null), "No cadence");
});

test("repeatsAutomatically agrees with parseCadence", () => {
  assert.equal(repeatsAutomatically("FREQ=MONTHLY;INTERVAL=6"), true);
  assert.equal(repeatsAutomatically("FREQ=MONTHLY;COUNT=4"), false);
});

test("nextDueLabel never invents a date", () => {
  assert.equal(nextDueLabel({ next_due: "2026-03-01" }), "2026-03-01");
  assert.equal(nextDueLabel({ next_due: null }), "Nothing scheduled");
  assert.equal(nextDueLabel({}), "Nothing scheduled");
});

test("dayValue narrows a timestamp to the day the API dates in", () => {
  assert.equal(dayValue("2026-03-01T00:00:00Z"), "2026-03-01");
  assert.equal(dayValue("2026-03-01"), "2026-03-01");
  assert.equal(dayValue(""), "");
  assert.equal(dayValue(null), "");
});

test("every preset is a rule the app can both show and step", () => {
  for (const p of CADENCE_PRESETS) {
    assert.ok(parseCadence(p.value), `${p.value} must parse`);
    assert.ok(p.label.length > 0);
  }
});
