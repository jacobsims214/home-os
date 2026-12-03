package sqlutil

import (
	"slices"
	"strings"
	"unicode"
)

// likeWildcards are the characters a LIKE/ILIKE pattern gives meaning to. They
// are kept inside a Word (never treated as separators) so EscapeLike — not
// silent deletion — is what makes a caller's % or _ literal.
const likeWildcards = `%_\`

// splitWord reports whether r separates words: anything that is not a letter,
// a digit or a LIKE wildcard character. A hyphen, slash, comma, parenthesis or
// apostrophe between words is a spelling of the space, so "School-Tax" is the
// same two words as "School Tax".
func splitWord(r rune) bool {
	return !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune(likeWildcards, r)
}

// Words splits a search query into the words an ILIKE match requires: runs of
// letters, digits and LIKE wildcard characters (% _ \), lower-cased,
// de-duplicated, in query order.
//
// Unlike a general-language tokenizer (guides' queryWords) it drops no stop
// words and no short words: a word the caller typed is a word the record must
// have, so "Water Bill" never quietly falls back to matching "bill" alone.
// Wildcard characters stay in the word, where EscapeLike makes them literal.
func Words(query string) []string {
	var out []string
	for _, w := range strings.FieldsFunc(strings.ToLower(query), splitWord) {
		if !slices.Contains(out, w) {
			out = append(out, w)
		}
	}
	return out
}

// EveryWordPatterns turns a query into the LIKE/ILIKE patterns a record must
// match *all* of: one "%word%" per Words(query), each with its wildcards
// escaped by ContainsPattern, so % and _ typed by a caller stay literal.
//
// A blank query yields nil, which callers treat as "no filter". A query with
// no words at all ("***", "---") yields the single pattern for the literal
// query, so it still narrows instead of matching everything.
//
// Match a record's searchable text against every pattern with ESCAPE '\':
//
//	AND (coalesce(cardinality($1::text[]), 0) = 0
//	     OR (SELECT bool_and(doc ILIKE p ESCAPE '\') FROM unnest($1::text[]) AS p))
//
// The coalesce matters: a nil slice is SQL NULL, and cardinality(NULL) is
// NULL, so without it the whole AND is NULL and the query matches nothing.
func EveryWordPatterns(query string) []string {
	if strings.TrimSpace(query) == "" {
		return nil
	}
	words := Words(query)
	if len(words) == 0 {
		return []string{ContainsPattern(query)}
	}
	out := make([]string, len(words))
	for i, w := range words {
		out[i] = ContainsPattern(w)
	}
	return out
}
