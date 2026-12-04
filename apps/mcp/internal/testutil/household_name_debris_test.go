package testutil

// Tests for migration 097 (#5996): the household name debris is repaired, and
// THE CHECK — household_stray_person_refs() — is the regression test.
//
// The defect: a household's calendar events, bills and documents named
// children who are not in the family (Liam/Ava/Nora against a family of
// Amber/Jacob/Lily/Maya/Noah). Verified on production 2026-12-03 as data
// debris, not a scoping bug, so the repair is a data fix (097) and the thing
// that stops it coming back unseen is this query.
//
// The test's job is twofold and the second half is the important one:
//
//  1. the check finds debris when it is there, and says WHICH row and WHICH
//     name — a check that only says "something is wrong" gets ignored;
//  2. the check can FAIL — the debris is written back after the repair and the
//     check reports it again. A check that cannot fail is not a check.
//
// Migration 097's one-time repair runs over every household as the migration
// applies, so a household seeded AFTER the template was migrated is
// unrepaired by definition; the test calls repair_household_name_debris()
// itself, which is the same function the deploy runs.

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// stain seeds one household whose real people are the war-game family and
// whose rows carry the production debris.
func strayFamily(t *testing.T, pool *pgxpool.Pool) (household uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	mustScan(t, pool.QueryRow(ctx,
		`INSERT INTO households (name, timezone) VALUES ('Sims Family (war game)', 'America/New_York') RETURNING id`,
	), &household)
	for _, n := range []struct{ name, rel string }{
		{"Amber", "parent"}, {"Jacob", "parent"}, {"Lily", "child"}, {"Maya", "child"}, {"Noah", "child"},
	} {
		mustExec(t, pool, `INSERT INTO people (household_id, display_name, relationship) VALUES ($1,$2,$3)`,
			household, n.name, n.rel)
	}
	// The household's own vocabulary: the dog, the pediatrician, the vet.
	mustExec(t, pool, `INSERT INTO pets (household_id, name) VALUES ($1,'Biscuit')`, household)
	mustExec(t, pool, `INSERT INTO vendors (household_id, name) VALUES ($1,'Riverside Pediatrics'), ($1,'Riverside Animal Hospital')`, household)
	mustExec(t, pool, `INSERT INTO properties (household_id, name) VALUES ($1,'Main Residence')`, household)

	var family, bills uuid.UUID
	mustScan(t, pool.QueryRow(ctx,
		`INSERT INTO calendars (household_id,name,type,caldav_uid) VALUES ($1,'Family','family','cal-5996-family') RETURNING id`,
		household), &family)
	mustScan(t, pool.QueryRow(ctx,
		`INSERT INTO calendars (household_id,name,type,caldav_uid) VALUES ($1,'Bills','bills','cal-5996-bills') RETURNING id`,
		household), &bills)

	event := func(cal uuid.UUID, uid, title, desc string) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		mustScan(t, pool.QueryRow(ctx,
			`INSERT INTO calendar_objects (calendar_id, uid, ical_data, etag)
			 VALUES ($1, $2::text, json_build_object('title',$3::text,'description',$4::text,
			         'start','2026-12-01T09:00:00-05:00')::text, $5::text) RETURNING id`,
			cal, uid, title, desc, "e-"+uid), &id)
		return id
	}

	// The debris, exactly as production carries it.
	event(family, "liam-soccer", "Liam: soccer practice", "")
	event(family, "liam-dentist", "Liam: dentist", "")
	event(family, "liam-remind", "REMIND: Write check for Liam's field trip", "")
	event(family, "ava-piano", "Ava: piano lesson", "Ava — Mondays, 45 min")
	event(family, "nora-preschool", "Nora: preschool", "Nora — Mon/Wed/Fri")
	event(bills, "pay-nora", "Pay Riverside Pediatrics bill — $35 (Nora well visit copay)", "")
	// Rows the check must NOT report, each for its own reason.
	event(family, "maya-soccer", "Maya's spring soccer registration CLOSES — fee $185", "")
	event(family, "jacob-pickup", "Jacob: picks up the kids (Amber has a late meeting)", "")
	event(family, "grandma", "Grandma's birthday", "")
	event(family, "vet-biscuit", "Pay vet bill — Biscuit ($82.50, Riverside Animal Hospital)", "")
	event(family, "recital", "Piano recital", "Recital for Maya at Mrs. Kim's studio")
	event(family, "hvac", "Change HVAC filter", "Every 90 days")
	// Tier 2: the label names nobody, the PROSE names an established stray.
	event(family, "thanks-run", "Thanksgiving prep grocery run (Jacob)",
		"Jacob is taking the kids (Ava, Liam, Nora) on the Thanksgiving prep grocery run.")

	mustExec(t, pool, `INSERT INTO bills (household_id,name,amount,frequency,due_day)
	                   VALUES ($1,'Pediatrician copay',35.00,'monthly',10)`, household)
	var blob uuid.UUID
	mustScan(t, pool.QueryRow(ctx, `INSERT INTO file_blobs (data,size) VALUES ('x',1) RETURNING id`), &blob)
	mustExec(t, pool, `INSERT INTO files (household_id,blob_id,name,content_type,size,entity_type,entity_id,title,category)
	                   VALUES ($1,$2,'Riverside Pediatrics statement 2026-11-10 (Nora, well visit copay).txt',
	                           'text/plain',42,'household',$1::uuid,
	                           'Riverside Pediatrics Statement 11/10/2026 — Nora Sims (well visit copay $35)','medical')`,
		household, blob)
	return household
}

// strayRefs is household_stray_person_refs() as "surface:ref" strings.
func strayRefs(t *testing.T, pool *pgxpool.Pool, household uuid.UUID) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		`SELECT surface || ':' || ref FROM household_stray_person_refs($1) ORDER BY 1`, household)
	if err != nil {
		t.Fatalf("check: %v", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatalf("scan: %v", err)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows: %v", err)
	}
	return out
}

func TestHouseholdNameDebris097(t *testing.T) {
	pool := NewPool(t)
	ctx := context.Background()
	household := strayFamily(t, pool)

	t.Run("the check finds the debris and names it", func(t *testing.T) {
		got := strayRefs(t, pool, household)
		// 7 label hits (3 Liam, 1 Ava, 2 Nora, 1 document) + 3 prose hits on
		// the one row whose description lists all three children.
		want := []string{
			"calendar:Ava", "calendar:Ava",
			"calendar:Liam", "calendar:Liam", "calendar:Liam", "calendar:Liam",
			"calendar:Nora", "calendar:Nora", "calendar:Nora",
			"document:Nora",
		}
		if strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("check = %v, want %v", got, want)
		}
	})

	t.Run("tier 2 reports prose that names an established stray", func(t *testing.T) {
		var where string
		if err := pool.QueryRow(ctx,
			`SELECT where_ FROM household_stray_person_refs($1) s
			   JOIN calendar_objects co ON co.id = s.id
			  WHERE co.uid = 'thanks-run' LIMIT 1`, household).Scan(&where); err != nil {
			t.Fatalf("tier 2 missed the prose row: %v", err)
		}
		if where != "text" {
			t.Errorf("where_ = %q, want text", where)
		}
	})

	t.Run("it does not report the legitimate rows", func(t *testing.T) {
		for _, s := range strayRefs(t, pool, household) {
			if strings.HasSuffix(s, ":Biscuit") || strings.HasSuffix(s, ":Riverside") ||
				strings.HasSuffix(s, ":Maya") || strings.HasSuffix(s, ":Amber") ||
				strings.HasSuffix(s, ":Jacob") || strings.HasSuffix(s, ":Grandma") ||
				strings.HasSuffix(s, ":Kim") {
				t.Errorf("the check reported %q, which is a pet/vendor/family member/relative, not debris", s)
			}
		}
	})

	t.Run("the repair empties the check", func(t *testing.T) {
		var cal, docs, bills int
		if err := pool.QueryRow(ctx,
			`SELECT calendar_superseded, documents_renamed, bills_renamed, stray_remaining
			   FROM repair_household_name_debris($1)`, household,
		).Scan(&cal, &docs, &bills, new(int)); err != nil {
			t.Fatalf("repair: %v", err)
		}
		if cal == 0 || docs == 0 {
			t.Fatalf("repair did nothing: cal=%d docs=%d bills=%d", cal, docs, bills)
		}
		if got := strayRefs(t, pool, household); len(got) != 0 {
			t.Fatalf("after the repair the check still reports %v", got)
		}
	})

	t.Run("the repair retires in place and never deletes", func(t *testing.T) {
		// The row is still readable by id, its text intact — that is what makes
		// an undo one UPDATE and what keeps a family's notes on it.
		var title string
		var superseded *string
		if err := pool.QueryRow(ctx,
			`SELECT calendar_event_label(ical_data, ical_raw), superseded_reason
			   FROM calendar_objects WHERE uid = 'liam-soccer'`,
		).Scan(&title, &superseded); err != nil {
			t.Fatalf("the retired row is gone: %v", err)
		}
		if title != "Liam: soccer practice" {
			t.Errorf("retired row's text changed: %q", title)
		}
		if superseded == nil || *superseded != "stranger_name" {
			t.Errorf("superseded_reason = %v, want stranger_name", superseded)
		}
	})

	t.Run("the prose row survives and its description is scrubbed", func(t *testing.T) {
		var desc string
		var superseded *string
		if err := pool.QueryRow(ctx,
			`SELECT ical_data::jsonb ->> 'description', superseded_reason
			   FROM calendar_objects WHERE uid = 'thanks-run'`,
		).Scan(&desc, &superseded); err != nil {
			t.Fatalf("prose row: %v", err)
		}
		if superseded != nil {
			t.Errorf("a real family row was retired for a description: %v", *superseded)
		}
		for _, n := range []string{"Ava", "Liam", "Nora"} {
			if strings.Contains(desc, n) {
				t.Errorf("description still names %s: %q", n, desc)
			}
		}
		if !strings.Contains(desc, "the kids") {
			t.Errorf("the scrub lost the sentence: %q", desc)
		}
	})

	t.Run("THE CHECK CAN FAIL: debris written back is reported again", func(t *testing.T) {
		var cal uuid.UUID
		mustScan(t, pool.QueryRow(ctx,
			`SELECT id FROM calendars WHERE household_id = $1 AND type = 'family'`, household), &cal)
		mustExec(t, pool, `INSERT INTO calendar_objects (calendar_id, uid, ical_data, etag)
		                   VALUES ($1,'debris-again', json_build_object('title','Liam: soccer practice')::text,'e9')`, cal)
		got := strayRefs(t, pool, household)
		if len(got) != 1 || got[0] != "calendar:Liam" {
			t.Fatalf("after re-injecting debris the check = %v, want [calendar:Liam]", got)
		}
		mustExec(t, pool, `DELETE FROM calendar_objects WHERE uid = 'debris-again'`)
		if got := strayRefs(t, pool, household); len(got) != 0 {
			t.Fatalf("check not empty after clearing: %v", got)
		}
	})

	t.Run("re-running the repair is a no-op", func(t *testing.T) {
		var before int
		mustScan(t, pool.QueryRow(ctx, `SELECT count(*) FROM calendar_changes`), &before)
		var cal, docs, bills, left int
		mustScan(t, pool.QueryRow(ctx,
			`SELECT calendar_superseded, documents_renamed, bills_renamed, stray_remaining
			   FROM repair_household_name_debris($1)`, household), &cal, &docs, &bills, &left)
		if cal != 0 || docs != 0 || bills != 0 {
			t.Errorf("second repair did work: cal=%d docs=%d bills=%d", cal, docs, bills)
		}
		var after int
		mustScan(t, pool.QueryRow(ctx, `SELECT count(*) FROM calendar_changes`), &after)
		if after != before {
			t.Errorf("second repair wrote %d calendar_changes rows", after-before)
		}
	})

	t.Run("the document keeps its subject and loses only the reference", func(t *testing.T) {
		var name string
		mustScan(t, pool.QueryRow(ctx,
			`SELECT name FROM files WHERE household_id = $1`, household), &name)
		if strings.Contains(name, "Nora") || strings.Contains(name, "Sims") {
			t.Errorf("file name still names the stranger: %q", name)
		}
		if !strings.Contains(name, "Riverside Pediatrics") || !strings.HasSuffix(name, ".txt") {
			t.Errorf("file name lost more than the reference: %q", name)
		}
	})
}
