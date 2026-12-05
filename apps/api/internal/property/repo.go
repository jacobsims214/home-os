package property

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"home-os/api/internal/legacyfinance"
)

// Repo provides read/write access to the properties and rooms tables
// using a pgx connection pool. All property methods are scoped to a
// household_id to enforce multi-tenant isolation.
type Repo struct {
	pool *pgxpool.Pool
}

// NewRepo creates a new property repository backed by the given connection pool.
func NewRepo(pool *pgxpool.Pool) *Repo {
	return &Repo{pool: pool}
}

// A property read is built from three parts, in the order of the Property
// struct (RowToAddrOfStructByPos scans by position):
//
//  1. the identity columns, which every role that may read a property gets;
//  2. the property row's own money columns;
//  3. the money derived from the family's loans and bills (#4704).
//
// Parts 2 and 3 have a real and a NULL form with the same columns, in the same
// order, of the same type; which pair a read uses is the whole of the money
// policy in the query. A caller whose role may not see money (#4806) reads
// part 1 only: the values never enter the process, and the loan and bill joins
// do not run. Every money column is cast to text, which is what the Property
// struct scans into, so the NULL form is a list of NULL::text of the same
// length and the two forms are interchangeable to pgx.
var (
	// selectPropertyIdentity is what a housesitter, a vendor and the family
	// all see.
	selectPropertyIdentity = `SELECT p.id, p.household_id, p.name, p.address, p.property_type, p.notes, p.created_at, p.updated_at`

	// selectPropertyRowMoney is the property row's own finance columns.
	selectPropertyRowMoney = `,
        p.purchase_price::text, p.purchase_date::text, p.current_value::text, p.down_payment::text`

	// selectDerivedMoney derives the legacy finance fields from the property's
	// loan and bills: the mortgage (lender, account number, amount, rate, term
	// and start date), the tax and insurance amounts and the HOA fee.
	// properties.mortgage_*, property_tax_* and insurance_* are never read;
	// migration 069 dropped them.
	selectDerivedMoney = `,
        m.original_amount::text, m.interest_rate::text, m.term_months::text, m.start_date::text,
        m.lender::text, m.account_number::text,
        (` + legacyfinance.AmountSQL(legacyfinance.PropertyTax, "tx") + `)::text,
        (` + legacyfinance.DueMonthsTextSQL("tx") + `)::text,
        (` + legacyfinance.AmountSQL(legacyfinance.PropertyInsurance, "ins") + `)::text,
        (` + legacyfinance.ProviderSQL("ins") + `)::text,
        (` + legacyfinance.AmountSQL(legacyfinance.HOAFee, "hoa") + `)::text
   FROM properties p` +
		legacyfinance.LoanJoin(legacyfinance.Mortgage, "m", "property_id", "p") +
		legacyfinance.BillJoin(legacyfinance.PropertyTax, "tx", "property_id", "p") +
		legacyfinance.BillJoin(legacyfinance.PropertyInsurance, "ins", "property_id", "p") +
		legacyfinance.BillJoin(legacyfinance.HOAFee, "hoa", "property_id", "p")

	// The no-money forms of parts 2 and 3: the same columns as NULL, and no
	// loan or bill in the query at all.
	selectPropertyRowMoneyNull = `,
        NULL::text, NULL::text, NULL::text, NULL::text`
	selectDerivedMoneyNull = `,
        NULL::text, NULL::text, NULL::text, NULL::text,
        NULL::text, NULL::text,
        NULL::text,
        NULL::text,
        NULL::text,
        NULL::text,
        NULL::text
   FROM properties p`
)

// selectPropertySQL is the property select for a caller who may (withMoney) or
// may not see money. A field added to selectPropertyRowMoney or
// selectDerivedMoney needs its NULL twin in the matching ...Null constant:
// TestSelectPropertySQLSkipsMoneyQuery compares the two column lists against
// Postgres and fails until it is added.
func selectPropertySQL(withMoney bool) string {
	if withMoney {
		return selectPropertyIdentity + selectPropertyRowMoney + selectDerivedMoney
	}
	return selectPropertyIdentity + selectPropertyRowMoneyNull + selectDerivedMoneyNull
}

// Finance is the legacy finance fields of a request, parsed. Each one is a
// partial update of the property's loan or bill; nil leaves it alone.
type Finance struct {
	Mortgage  legacyfinance.LoanFields
	Tax       legacyfinance.BillFields
	Insurance legacyfinance.BillFields
	HOA       legacyfinance.BillFields
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func getProperty(ctx context.Context, q querier, propertyID, householdID uuid.UUID, withMoney bool) (*Property, error) {
	rows, err := q.Query(ctx, selectPropertySQL(withMoney)+` WHERE p.id = $1 AND p.household_id = $2`, propertyID, householdID)
	if err != nil {
		return nil, fmt.Errorf("get property: %w", err)
	}
	defer rows.Close()

	property, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Property])
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("collect property: %w", err)
	}
	return property, nil
}

// applyFinance writes the legacy finance fields to the property's loan and
// bills, in the caller's transaction.
func applyFinance(ctx context.Context, tx pgx.Tx, s legacyfinance.Subject, f Finance) error {
	if err := legacyfinance.ApplyLoan(ctx, tx, s, legacyfinance.Mortgage, f.Mortgage); err != nil {
		return err
	}
	if err := legacyfinance.ApplyBill(ctx, tx, s, legacyfinance.PropertyTax, f.Tax); err != nil {
		return err
	}
	if err := legacyfinance.ApplyBill(ctx, tx, s, legacyfinance.PropertyInsurance, f.Insurance); err != nil {
		return err
	}
	return legacyfinance.ApplyBill(ctx, tx, s, legacyfinance.HOAFee, f.HOA)
}

// ListProperties returns all properties for a household. withMoney says
// whether the caller's role may see money (#4806): without it the loan and
// bill lookups are skipped and every money field comes back NULL.
func (r *Repo) ListProperties(ctx context.Context, householdID uuid.UUID, withMoney bool) ([]*Property, error) {
	rows, err := r.pool.Query(ctx, selectPropertySQL(withMoney)+` WHERE p.household_id = $1 ORDER BY p.name`, householdID)
	if err != nil {
		return nil, fmt.Errorf("list properties: %w", err)
	}
	defer rows.Close()

	properties, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByPos[Property])
	if err != nil {
		return nil, fmt.Errorf("collect properties: %w", err)
	}
	return properties, nil
}

// GetProperty returns a single property by ID, scoped to the household.
// withMoney has the same meaning as in ListProperties.
func (r *Repo) GetProperty(ctx context.Context, propertyID, householdID uuid.UUID, withMoney bool) (*Property, error) {
	return getProperty(ctx, r.pool, propertyID, householdID, withMoney)
}

// CreateProperty inserts a new property, applies the legacy finance fields
// to loans/bills about it in the same transaction, and returns the created
// record. Nullable columns are passed through as-is (nil => NULL).
// withMoney has the same meaning as in ListProperties.
func (r *Repo) CreateProperty(ctx context.Context, householdID uuid.UUID, p *Property, fin Finance, withMoney bool) (*Property, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("create property: begin: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	var id uuid.UUID
	if err := tx.QueryRow(ctx,
		`INSERT INTO properties (
			household_id, name, address, property_type, notes,
			purchase_price, purchase_date, current_value, down_payment
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		RETURNING id`,
		householdID, p.Name, p.Address, p.PropertyType, p.Notes,
		p.PurchasePrice, p.PurchaseDate, p.CurrentValue, p.DownPayment,
	).Scan(&id); err != nil {
		return nil, fmt.Errorf("create property: %w", err)
	}
	s := legacyfinance.Subject{Col: "property_id", ID: id, HouseholdID: householdID, Name: p.Name}
	if err := applyFinance(ctx, tx, s, fin); err != nil {
		return nil, fmt.Errorf("create property: %w", err)
	}
	// The caller just wrote these fields; return them as stored, but only to
	// a role that may see money (write is family-only today, so that is
	// every caller of this path, and a widened write cannot leak by default).
	property, err := getProperty(ctx, tx, id, householdID, withMoney)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("create property: commit: %w", err)
	}
	return property, nil
}

// UpdateProperty updates an existing property and returns the updated record.
// name uses COALESCE(NULLIF($3, ”), name) so an empty/omitted name leaves the
// column unchanged (partial update); every nullable financial field uses
// COALESCE so nil leaves the column unchanged and a provided value overwrites
// it. address, property_type, and notes keep their original direct-assignment
// semantics (nil clears the column). The legacy finance fields are applied
// to the property's loan/bills in the same transaction, after the property
// is known to exist. Returns nil if the property was not found.
// withMoney has the same meaning as in ListProperties.
func (r *Repo) UpdateProperty(ctx context.Context, propertyID, householdID uuid.UUID, p *Property, fin Finance, withMoney bool) (*Property, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("update property: begin: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	var name string
	err = tx.QueryRow(ctx,
		`UPDATE properties
		 SET name = COALESCE(NULLIF($3, ''), name),
		     address = $4,
		     property_type = $5,
		     notes = $6,
		     purchase_price = COALESCE($7, purchase_price),
		     purchase_date = COALESCE($8, purchase_date),
		     current_value = COALESCE($9, current_value),
		     down_payment = COALESCE($10, down_payment),
		     updated_at = NOW()
		 WHERE id = $1 AND household_id = $2
		 RETURNING name`,
		propertyID, householdID,
		p.Name, p.Address, p.PropertyType, p.Notes,
		p.PurchasePrice, p.PurchaseDate, p.CurrentValue, p.DownPayment,
	).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("update property: %w", err)
	}
	s := legacyfinance.Subject{Col: "property_id", ID: propertyID, HouseholdID: householdID, Name: name}
	if err := applyFinance(ctx, tx, s, fin); err != nil {
		return nil, fmt.Errorf("update property: %w", err)
	}
	property, err := getProperty(ctx, tx, propertyID, householdID, withMoney)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("update property: commit: %w", err)
	}
	return property, nil
}

// CountAssets returns how many assets are located in the property (directly
// or through one of its rooms). Deleting the property deletes them too: the
// assets.property_id FK is ON DELETE CASCADE since migration 038. Returns
// found=false when the property is missing or belongs to another family.
func (r *Repo) CountAssets(ctx context.Context, propertyID, householdID uuid.UUID) (count int, found bool, err error) {
	err = r.pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM assets a WHERE a.property_id = p.id AND a.household_id = p.household_id)
		 FROM properties p WHERE p.id = $1 AND p.household_id = $2`,
		propertyID, householdID,
	).Scan(&count)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("count property assets: %w", err)
	}
	return count, true, nil
}

// DeleteProperty deletes a property by ID, scoped to the household, with its
// rooms and assets (CASCADE). Files and secrets about them are re-homed to the
// family by the rehome_entity_refs trigger. Returns the number of assets
// deleted, and found=false if the property was not found.
func (r *Repo) DeleteProperty(ctx context.Context, propertyID, householdID uuid.UUID) (assets int, found bool, err error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return 0, false, fmt.Errorf("delete property: begin: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	err = tx.QueryRow(ctx,
		`SELECT count(*) FROM assets WHERE property_id = $1 AND household_id = $2`,
		propertyID, householdID,
	).Scan(&assets)
	if err != nil {
		return 0, false, fmt.Errorf("delete property: count assets: %w", err)
	}
	tag, err := tx.Exec(ctx,
		`DELETE FROM properties WHERE id = $1 AND household_id = $2`,
		propertyID, householdID,
	)
	if err != nil {
		return 0, false, fmt.Errorf("delete property: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return 0, false, nil
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, false, fmt.Errorf("delete property: commit: %w", err)
	}
	return assets, true, nil
}

// ListRooms returns all rooms for a property.
func (r *Repo) ListRooms(ctx context.Context, propertyID uuid.UUID) ([]*Room, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, property_id, name, floor, notes, created_at
		 FROM rooms WHERE property_id = $1 ORDER BY floor, name`,
		propertyID,
	)
	if err != nil {
		return nil, fmt.Errorf("list rooms: %w", err)
	}
	defer rows.Close()

	rooms, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByPos[Room])
	if err != nil {
		return nil, fmt.Errorf("collect rooms: %w", err)
	}
	return rooms, nil
}

// CreateRoom inserts a new room under a property and returns the created
// record. rooms.household_id is written explicitly (domain model v2); the
// database rejects a property of another family.
func (r *Repo) CreateRoom(ctx context.Context, householdID, propertyID uuid.UUID, name string, floor *int, notes *string) (*Room, error) {
	rows, err := r.pool.Query(ctx,
		`INSERT INTO rooms (household_id, property_id, name, floor, notes)
		 VALUES ($1, $2, $3, $4, $5)
		 RETURNING id, property_id, name, floor, notes, created_at`,
		householdID, propertyID, name, floor, notes,
	)
	if err != nil {
		return nil, fmt.Errorf("create room: %w", err)
	}
	defer rows.Close()

	room, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Room])
	if err != nil {
		return nil, fmt.Errorf("collect created room: %w", err)
	}
	return room, nil
}

// GetRoom returns one room of a property in this household, or nil when it
// does not exist or belongs to another family. Scoped through the property,
// the same way ListRooms is, so a room id alone never widens the caller's
// reach.
func (r *Repo) GetRoom(ctx context.Context, householdID, propertyID, roomID uuid.UUID) (*Room, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, property_id, name, floor, notes, created_at
		 FROM rooms WHERE id = $1 AND property_id = $2 AND household_id = $3`,
		roomID, propertyID, householdID,
	)
	if err != nil {
		return nil, fmt.Errorf("get room: %w", err)
	}
	defer rows.Close()

	room, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Room])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("collect room: %w", err)
	}
	return room, nil
}

// CountRoomAssets counts the assets that would fall out of a room if it were
// deleted, for the confirm prompt. found is false when the room is not in this
// property of this household.
func (r *Repo) CountRoomAssets(ctx context.Context, householdID, propertyID, roomID uuid.UUID) (count int, found bool, err error) {
	err = r.pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM assets a
		         WHERE a.room_id = rm.id AND a.household_id = $3)
		 FROM rooms rm
		 WHERE rm.id = $1 AND rm.property_id = $2 AND rm.household_id = $3`,
		roomID, propertyID, householdID,
	).Scan(&count)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("count room assets: %w", err)
	}
	return count, true, nil
}

// UpdateRoom renames a room and/or changes its floor and notes. A nil field is
// left as it is (name is never blank: the handler rejects that first). setFloor
// says whether the request named the floor at all, so JSON null clears it while
// an absent floor keeps it. found is false when the room is not in this
// property of this household.
func (r *Repo) UpdateRoom(ctx context.Context, householdID, propertyID, roomID uuid.UUID, name *string, floor *int, setFloor bool, notes *string) (*Room, bool, error) {
	rows, err := r.pool.Query(ctx,
		`UPDATE rooms
		 SET name = COALESCE(NULLIF($4, ''), name),
		     floor = CASE WHEN $5 THEN $6 ELSE floor END,
		     notes = COALESCE($7, notes)
		 WHERE id = $1 AND property_id = $2 AND household_id = $3
		 RETURNING id, property_id, name, floor, notes, created_at`,
		roomID, propertyID, householdID, name, setFloor, floor, notes,
	)
	if err != nil {
		return nil, false, fmt.Errorf("update room: %w", err)
	}
	defer rows.Close()

	room, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Room])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("collect updated room: %w", err)
	}
	return room, true, nil
}

// DeleteRoom removes a room and keeps the things in it: assets.room_id is
// ON DELETE SET NULL and assets_derive_property() only rewrites property_id
// when room_id is not null, so each asset stays in the property and appears
// under "Not in a room" instead of vanishing (038_domain_model_v2_add). The
// returned count is how many assets were kept.
func (r *Repo) DeleteRoom(ctx context.Context, householdID, propertyID, roomID uuid.UUID) (assetsKept int, found bool, err error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return 0, false, fmt.Errorf("delete room: begin: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	err = tx.QueryRow(ctx,
		`SELECT count(*) FROM assets WHERE room_id = $1 AND household_id = $2`,
		roomID, householdID,
	).Scan(&assetsKept)
	if err != nil {
		return 0, false, fmt.Errorf("delete room: count assets: %w", err)
	}

	tag, err := tx.Exec(ctx,
		`DELETE FROM rooms WHERE id = $1 AND property_id = $2 AND household_id = $3`,
		roomID, propertyID, householdID,
	)
	if err != nil {
		return 0, false, fmt.Errorf("delete room: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return 0, false, nil
	}

	if err := tx.Commit(ctx); err != nil {
		return 0, false, fmt.Errorf("delete room: commit: %w", err)
	}
	return assetsKept, true, nil
}
