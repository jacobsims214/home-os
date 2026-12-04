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
// Field order MUST match the column order every query selects
// (id, name, timezone, default_property_id, settings, created_at, updated_at):
// CreateHousehold collects rows with pgx.RowToAddrOfStructByPos, which maps by
// position — a field added in the wrong place silently shifts every column
// after it into the wrong field.
type Household struct {
	ID        uuid.UUID
	Name      string
	Timezone  string
	// DefaultPropertyID is the house a new record is filed under by default
	// (households.default_property_id, migration 017). Null means the family
	// has not picked one. A same-family FK (migration 093) guarantees the
	// property belongs to THIS household.
	DefaultPropertyID *uuid.UUID
	Settings          []byte
	CreatedAt         time.Time
	UpdatedAt         time.Time
}
