package calendar

// #6058: the calendars object — which kinds a person may create, and which are
// refused a rename or delete. The refusals themselves are guarded in the repo
// inside the transaction (RenameCalendar / DeleteCalendar, FOR UPDATE on the
// row's type), so an integration test needs Postgres; these are the pure rules
// both the guard and the handler's sentence are built from, and they are what
// keeps "bills" and "maintenance" out of the create form's enum.

import (
	"strings"
	"testing"
)

func TestValidCalendarType(t *testing.T) {
	for _, typ := range []string{"family", "vehicles", "properties", "custom"} {
		if !ValidCalendarType(typ) {
			t.Errorf("ValidCalendarType(%q) = false, want true: a person may make one", typ)
		}
	}
	for _, typ := range []string{"bills", "maintenance", "", "Family", "tasks"} {
		if ValidCalendarType(typ) {
			t.Errorf("ValidCalendarType(%q) = true, want false: the system kinds and typos are refused", typ)
		}
	}
}

func TestIsSystemCalendarType(t *testing.T) {
	if !IsSystemCalendarType("bills") || !IsSystemCalendarType("maintenance") {
		t.Fatal("bills and maintenance mirror Money and Upkeep: rename/delete must be refused")
	}
	for _, typ := range []string{"family", "vehicles", "properties", "custom", ""} {
		if IsSystemCalendarType(typ) {
			t.Errorf("IsSystemCalendarType(%q) = true: a household calendar must stay renameable", typ)
		}
	}
}

// A refusal that does not say where the thing IS changed is a dead end: the
// reason must name Money or Upkeep so the person has somewhere to go.
func TestSystemCalendarReasonNamesWhereToGo(t *testing.T) {
	if got := SystemCalendarReason("bills"); got == "" || !strings.Contains(got, "Money") {
		t.Errorf("bills reason = %q, want it to name Money", got)
	}
	if got := SystemCalendarReason("maintenance"); got == "" || !strings.Contains(got, "Upkeep") {
		t.Errorf("maintenance reason = %q, want it to name Upkeep", got)
	}
	if got := SystemCalendarReason("custom"); got == "" {
		t.Error("every kind needs a reason: an empty message refuses without saying why")
	}
}
