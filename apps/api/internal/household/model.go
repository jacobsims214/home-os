// Package household manages households and memberships.
// It provides the domain model and database repository for the households
// and memberships tables.
package household

import (
	"time"

	"github.com/google/uuid"
)

// Household represents a household from the households table.
//
// It is serialized straight to the wire (GET /api/v1/households/me), so every
// field carries an explicit json tag. Untagged, Go names this object "ID",
// "Name", "Timezone", … and the UI's data.timezone / data.name were undefined
// on every family, silently (#5300). A struct sent to a client without tags
// has a wire contract decided by accident.
//
// Field order MUST match the column order every query selects
// (id, name, timezone, default_property_id, settings, created_at, updated_at):
// CreateHousehold collects rows with pgx.RowToAddrOfStructByPos, which maps by
// position — a field added in the wrong place silently shifts every column
// after it into the wrong field.
type Household struct {
	ID       uuid.UUID `json:"id"`
	Name     string    `json:"name"`
	Timezone string    `json:"timezone"`
	// DefaultPropertyID is the house a new record is filed under by default
	// (households.default_property_id, migration 017). Null means the family
	// has not picked one. A same-family FK (migration 093) guarantees the
	// property belongs to THIS household.
	//
	// Not serialized on this struct: GET /households/me's exact key set is
	// pinned by apicontract.TestHouseholdWireKeys, and the UI reads the
	// default from GET /me/households (household.UserHousehold), which carries
	// it explicitly.
	DefaultPropertyID *uuid.UUID `json:"-"`
	// Settings is the households.settings JSONB blob: internal storage with no
	// client consumer, and as []byte it would reach the wire as base64. It is
	// deliberately not serialized; give it a typed field like the others above
	// if a client ever needs it.
	Settings  []byte    `json:"-"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}
