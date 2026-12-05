package bill

import (
	"testing"

	"home-os/mcp/internal/testutil"
)

// TestBillFind_QueryMatchesAllWords pins bill search recall: every word of
// the query must appear somewhere in the bill's name, category or notes, in
// any order and any case — not as one contiguous substring.
//
// The reported defect: a family asked for "School Tax" and bill_find returned
// nothing, while the bill "School district property tax" existed.
func TestBillFind_QueryMatchesAllWords(t *testing.T) {
	pool := testutil.NewPool(t)
	ctx, hh := testutil.SeedHousehold(t, pool)

	schoolTax := insertBill(t, pool, hh.HouseholdID, "School district property tax", 2400, 10, ptr("Taxes"), false, nil)
	water := insertBill(t, pool, hh.HouseholdID, "City water and sewer", 90, 3, ptr("Utilities"), false, nil)
	netflix := insertBill(t, pool, hh.HouseholdID, "Netflix", 15.49, 20, ptr("Streaming"), true, ptr("monthly streaming plan"))
	percents := insertBill(t, pool, hh.HouseholdID, "100% Renewable energy", 70, 5, ptr("Utilities"), false, nil)

	tests := []struct {
		name  string
		query string
		want  []string
	}{
		// The reported miss: two everyday words, non-adjacent in the name.
		{"reported School Tax", "School Tax", []string{schoolTax}},
		{"reported, other order", "tax school", []string{schoolTax}},
		// A second multi-word case across name and category.
		{"second multi-word across name and category", "water utilities", []string{water}},
		// A third: one word in the name, one in the notes.
		{"third multi-word across name and notes", "netflix streaming", []string{netflix}},
		// A single word still works, any case.
		{"single word", "SEWER", []string{water}},
		// One unmatched word means no result, even when the rest match.
		{"one unmatched word", "School mortgage", nil},
		{"one unmatched word in a note-bearing bill", "netflix mortgage", nil},
		// Case-insensitivity across every word.
		{"every word in another case", "SCHOOL DISTRICT PROPERTY TAX", []string{schoolTax}},
		// LIKE wildcards stay literal: % must not match everything, and a
		// query that is only a wildcard matches only text containing one.
		{"percent is literal", "%", []string{percents}},
		{"underscore is literal", "_", nil},
		{"wildcard inside a word stays literal", "100%", []string{percents}},
		{"escaped percent does not match other bills", "scho%l", nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := findBills(t, ctx, pool, map[string]any{"query": tc.query})
			ids := make([]string, len(got))
			for i, b := range got {
				ids[i] = b.ID
			}
			if len(ids) != len(tc.want) || (len(ids) > 0 && !sameIDSet(ids, tc.want)) {
				t.Errorf("bill_find query=%q = %s, want %v", tc.query, names(got), tc.want)
			}
		})
	}
}

// TestBillFind_QueryAllWordsEmptyBecauseOfSecondWord is the exact before/after
// of the reported defect, spelled out: the name contains the first word only,
// so a one-word query finds the bill and the two-word everyday name does not
// come back empty.
func TestBillFind_QueryAllWordsEmptyBecauseOfSecondWord(t *testing.T) {
	pool := testutil.NewPool(t)
	ctx, hh := testutil.SeedHousehold(t, pool)
	tax := insertBill(t, pool, hh.HouseholdID, "School district property tax", 2400, 10, ptr("Taxes"), false, nil)

	oneWord, _ := findBills(t, ctx, pool, map[string]any{"query": "School"})
	if len(oneWord) != 1 || oneWord[0].ID != tax {
		t.Fatalf("query School = %s, want the property-tax bill", names(oneWord))
	}
	twoWords, env := findBills(t, ctx, pool, map[string]any{"query": "School Tax"})
	if len(twoWords) != 1 || twoWords[0].ID != tax {
		t.Fatalf("query \"School Tax\" = %s (%s), want the property-tax bill", names(twoWords), env.Summary)
	}
}

// sameIDSet reports whether a and b contain the same ids in any order.
func sameIDSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	seen := make(map[string]int, len(a))
	for _, id := range a {
		seen[id]++
	}
	for _, id := range b {
		seen[id]--
		if seen[id] < 0 {
			return false
		}
	}
	return true
}

// TestBillFind_QueryAbsentListsEveryBill is the regression the fix first
// introduced: no query argument is a NULL pattern array, and cardinality(NULL)
// is NULL, so without coalesce every unfiltered bill_find returned nothing.
func TestBillFind_QueryAbsentListsEveryBill(t *testing.T) {
	pool := testutil.NewPool(t)
	ctx, hh := testutil.SeedHousehold(t, pool)
	a := insertBill(t, pool, hh.HouseholdID, "School district property tax", 2400, 10, ptr("Taxes"), false, nil)
	b := insertBill(t, pool, hh.HouseholdID, "Netflix", 15.49, 20, ptr("Streaming"), true, nil)

	for _, args := range []map[string]any{nil, {}, {"query": ""}, {"query": "   "}} {
		got, _ := findBills(t, ctx, pool, args)
		ids := make([]string, len(got))
		for i, bill := range got {
			ids[i] = bill.ID
		}
		if len(ids) != 2 || !sameIDSet(ids, []string{a, b}) {
			t.Errorf("bill_find(%v) = %s, want both bills", args, names(got))
		}
	}
}
