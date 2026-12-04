package main

// #5997: "make me a list I can hand Jacob" was answered with a note, and
// Jacob found nothing on the Lists page. The cause was not a model failure:
// list_create's description said only "Start a list, optionally copied from
// a template, and with first items" — never what a list is FOR — while
// note_create's pointed at list_create and never got a pointer back. A
// description is the only thing an agent sees before it picks a tool, so
// these tests pin the pair:
//
//  1. both descriptions are served, fit the catalog's 200-character limit,
//     and name the job each tool does;
//  2. each points at the other as the wrong tool in one clause, in both
//     directions — the half that was missing is the defect;
//  3. the "list I can hand Jacob" words an agent actually reasons over
//     ("list", "checklist", "tick", "items") are in list_create's
//     description, and "note"/"free text" are not the only thing it says.

import (
	"strings"
	"testing"
)

// descriptionOf returns one registered tool's description as tools/list
// serves it.
func descriptionOf(t *testing.T, name string) string {
	t.Helper()
	srv := newRegisteredServer(t)
	st, ok := srv.MCPServer().ListTools()[name]
	if !ok {
		t.Fatalf("%s is not registered", name)
	}
	return st.Tool.Description
}

// TestListCreateDescribesItsJob is the #5997 guard on list_create. Both
// halves matter: what a list is for (so "make me a list" picks it), and
// when a note is the right tool (so the pair is unambiguous).
func TestListCreateDescribesItsJob(t *testing.T) {
	t.Parallel()
	desc := descriptionOf(t, "list_create")
	lower := strings.ToLower(desc)

	if n := len([]rune(desc)); n == 0 || n > 200 {
		t.Errorf("list_create description is %d characters; the catalog allows 200", n)
	}
	for _, want := range []struct{ term, why string }{
		{"checklist", "names the job: a shared, checkable list"},
		{"tick", "says items get ticked off, which is what makes it a list and not a note"},
		{"item", "says what it returns (a list with items)"},
		{"note_create", "points at the tool for free text"},
	} {
		if !strings.Contains(lower, want.term) {
			t.Errorf("list_create description does not mention %q (%s): %q", want.term, want.why, desc)
		}
	}
	// The original defect in one line: the description must not be a template
	// story with no purpose.
	if strings.HasPrefix(lower, "start a list, optionally") {
		t.Errorf("list_create description still opens with the template mechanics, not the job: %q", desc)
	}
}

// TestNoteCreatePointsAtLists is the other half of #5997: note_create must
// say plainly what a note is (free text), and send anything with items to
// tick off to list_create.
func TestNoteCreatePointsAtLists(t *testing.T) {
	t.Parallel()
	desc := descriptionOf(t, "note_create")
	lower := strings.ToLower(desc)

	if n := len([]rune(desc)); n == 0 || n > 200 {
		t.Errorf("note_create description is %d characters; the catalog allows 200", n)
	}
	for _, want := range []struct{ term, why string }{
		{"free-text", "says what a note is: free text, not a structure"},
		{"list_create", "points at the tool for anything with items to tick off"},
	} {
		if !strings.Contains(lower, want.term) {
			t.Errorf("note_create description does not mention %q (%s): %q", want.term, want.why, desc)
		}
	}
	for _, bad := range []string{"checklists (grocery, chores, packing)"} {
		if strings.Contains(lower, bad) {
			t.Errorf("note_create still carries the old one-sided clause %q: %q", bad, desc)
		}
	}
}

// TestListAndNoteDescriptionsPointAtEachOther states the invariant the two
// tests above test one side each of: the pair names each other, so an agent
// reading either one learns where its sibling belongs. A description edit
// that helps one tool and silently re-opens #5997 (only one direction) fails
// here.
func TestListAndNoteDescriptionsPointAtEachOther(t *testing.T) {
	t.Parallel()
	list := strings.ToLower(descriptionOf(t, "list_create"))
	note := strings.ToLower(descriptionOf(t, "note_create"))

	if !strings.Contains(list, "note_create") {
		t.Errorf("list_create does not point at note_create: %q", list)
	}
	if !strings.Contains(note, "list_create") {
		t.Errorf("note_create does not point at list_create: %q", note)
	}
	// A shared phrase so the pair is one instruction, not two opinions. Both
	// must say tick/check off: that is the difference between the two tools.
	if !strings.Contains(list, "tick") {
		t.Errorf("list_create does not say items are ticked off: %q", list)
	}
	if strings.Contains(note, "tick off items") {
		t.Errorf("note_create promises ticking off, which it cannot do: %q", note)
	}
}
