package pet

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// pets.date_of_birth is a DATE. The UI's <input type="date"> sends
// "2020-05-12" and the API used to decode date_of_birth into a *time.Time,
// which only accepts RFC3339: every save of a pet with a birthday was a 400
// (#6028). These are the two wire shapes that must both work.
func TestParseDate(t *testing.T) {
	tests := []struct {
		name string
		in   *string
		want string // "" for nil
		bad  bool
	}{
		{name: "date only, what the UI sends", in: strptr("2020-05-12"), want: "2020-05-12"},
		{name: "date only with surrounding space", in: strptr(" 2020-05-12 "), want: "2020-05-12"},
		{name: "legacy RFC3339 timestamp", in: strptr("2020-05-12T00:00:00Z"), want: "2020-05-12"},
		{name: "legacy timestamp with an offset keeps its own day", in: strptr("2020-05-12T23:30:00-05:00"), want: "2020-05-12"},
		{name: "empty string means no date", in: strptr(""), want: ""},
		{name: "null means no date", in: nil, want: ""},
		{name: "a real sentence is rejected", in: strptr("June 2021"), bad: true},
		{name: "an impossible month is rejected", in: strptr("2020-13-01"), bad: true},
		{name: "a timestamp without a zone is rejected", in: strptr("2020-05-12T00:00:00"), bad: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseDate(tc.in)
			if tc.bad {
				assert.Error(t, err)
				assert.Nil(t, got)
				return
			}
			require.NoError(t, err)
			if tc.want == "" {
				assert.Nil(t, got)
				return
			}
			require.NotNil(t, got)
			assert.Equal(t, tc.want, got.Format(dateLayout))
			// Midnight UTC: a DATE read into a time must never shift the day.
			assert.Equal(t, 0, got.Hour())
		})
	}
}

// The response must be the same YYYY-MM-DD the request takes, so a GET → PUT
// round-trip through the UI does not change the pet's birthday.
func TestToPetResponseDateOfBirthIsDateOnly(t *testing.T) {
	dob := time.Date(2020, 5, 12, 0, 0, 0, 0, time.UTC)
	resp := toPetResponse(&Pet{Name: "Biscuit", DateOfBirth: &dob})
	require.NotNil(t, resp.DateOfBirth)
	assert.Equal(t, "2020-05-12", *resp.DateOfBirth)

	// No birthday: the field is absent, not a zero date.
	none := toPetResponse(&Pet{Name: "Biscuit"})
	assert.Nil(t, none.DateOfBirth)
}

func strptr(s string) *string { return &s }
