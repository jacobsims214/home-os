package sqlutil

import (
	"slices"
	"testing"
)

func TestWords(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"   ", nil},
		{"School Tax", []string{"school", "tax"}},
		{"SCHOOL tax", []string{"school", "tax"}},
		{"  School   Tax  ", []string{"school", "tax"}},
		// Punctuation between words is the same word break as a space: it is
		// not something the record's text has to contain.
		{"School-Tax", []string{"school", "tax"}},
		{"school/tax", []string{"school", "tax"}},
		{"property tax (county)", []string{"property", "tax", "county"}},
		{"St. Mary's", []string{"st", "mary", "s"}},
		// Digits are words, and a repeated word is required once.
		{"401k 401k loan", []string{"401k", "loan"}},
		// No stop-word or short-word dropping: every typed word is required.
		{"The Water Bill", []string{"the", "water", "bill"}},
		{"a", []string{"a"}},
		{"5", []string{"5"}},
		// LIKE wildcards stay inside the word: escaping, not splitting, is
		// what makes them literal.
		{"%", []string{"%"}},
		{"100%", []string{"100%"}},
		{"Sch_ol", []string{"sch_ol"}},
		{`back\slash`, []string{`back\slash`}},
		{"100%_off", []string{"100%_off"}},
		// Symbols only: no words at all (callers fall back to the literal query).
		{"***", nil},
		{"---", nil},
		{"Führerschein Gebühr", []string{"führerschein", "gebühr"}},
	}
	for _, tc := range cases {
		if got := Words(tc.in); !slices.Equal(got, tc.want) {
			t.Errorf("Words(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestEveryWordPatterns(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"   ", nil},
		// The reported miss: "School Tax" must become two required patterns,
		// not one substring "School district property tax" cannot hold.
		{"School Tax", []string{"%school%", "%tax%"}},
		{"tax school", []string{"%tax%", "%school%"}},
		{"School-Tax", []string{"%school%", "%tax%"}},
		// Wildcards stay literal: escaped, so they cannot widen the match.
		{"%", []string{`%\%%`}},
		{"100%", []string{`%100\%%`}},
		{"Sch_ol", []string{`%sch\_ol%`}},
		{`back\slash`, []string{`%back\\slash%`}},
		{"a b c", []string{"%a%", "%b%", "%c%"}},
		// No words at all falls back to the literal whole query.
		{"---", []string{"%---%"}},
	}
	for _, tc := range cases {
		if got := EveryWordPatterns(tc.in); !slices.Equal(got, tc.want) {
			t.Errorf("EveryWordPatterns(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
