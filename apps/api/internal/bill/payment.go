package bill

// The bill_payments ledger (migration 090): the READ the family never had.
//
// 090 created the table, and bill_pay (apps/mcp/internal/bill/write.go) is its
// only writer. Until this file there was no way to read it back: a bill's
// payment history was invisible, and a payment recorded by mistake could not
// be removed. These two repo methods are that read and that removal.
//
// THE LEDGER IS NOT THE CACHE. bills.paid_date / bills.paid_for_due_date stay
// the derived cache of the LATEST payment, and every other reader still uses
// them (090's header: switching the readers over is a separate ticket). This
// file only reads and deletes ledger rows; it never touches the cache, and it
// does NOT record a payment — that is bill_pay (mark paid), which writes the
// cache in the same transaction, and a second writer of that cache is exactly
// what 090 refused to add.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// ErrPaymentNotFound: no such payment of this bill in this family. A payment
// of another family's bill answers the same way an unknown id does, so an id
// cannot be walked to learn that another family's payment exists.
var ErrPaymentNotFound = errors.New("bill payment not found")

// Payment is one row of bill_payments, as the API serializes it.
type Payment struct {
	ID          uuid.UUID
	BillID      uuid.UUID
	HouseholdID uuid.UUID
	// Amount is what was actually paid, not what was owed. NULL means "a
	// payment happened; nobody recorded how much" (090) — never 0.
	Amount pgtype.Numeric
	// PaidOn is when the money moved.
	PaidOn time.Time
	// PaidForDueDate is the due cycle this payment settles; NULL for a bill
	// with no usable schedule (090).
	PaidForDueDate *time.Time
	// Method is "card", "ach", "check", "cash" — free text, often NULL.
	Method *string
	Note   *string
	// IsReconstructed is TRUE for a row 090 rebuilt from bills.paid_date: the
	// payment is inferred, not observed. The UI says so rather than letting an
	// inferred history read as a record.
	IsReconstructed bool
	CreatedAt       time.Time
}

const paymentColumns = `id, bill_id, household_id, amount, paid_on, paid_for_due_date,
	method, note, is_reconstructed, created_at`

func scanPayment(row pgx.Row) (*Payment, error) {
	p := &Payment{}
	if err := row.Scan(&p.ID, &p.BillID, &p.HouseholdID, &p.Amount, &p.PaidOn,
		&p.PaidForDueDate, &p.Method, &p.Note, &p.IsReconstructed, &p.CreatedAt); err != nil {
		return nil, err
	}
	return p, nil
}

// ListPayments returns this bill's payments, newest first — the shape
// idx_bill_payments_bill_paid (090) was created for. Scoped by household as
// well as bill: bill_id alone is already family-scoped (it is bills.id), and
// the filter costs nothing on a handful of rows per bill while making the
// tenant rule explicit at the call site.
func (r *Repo) ListPayments(ctx context.Context, billID, householdID uuid.UUID) ([]*Payment, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT `+paymentColumns+` FROM bill_payments
		 WHERE bill_id = $1 AND household_id = $2
		 ORDER BY paid_on DESC, created_at DESC`, billID, householdID)
	if err != nil {
		return nil, fmt.Errorf("list bill payments: %w", err)
	}
	defer rows.Close()
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*Payment, error) {
		return scanPayment(row)
	})
	if err != nil {
		return nil, fmt.Errorf("collect bill payments: %w", err)
	}
	return out, nil
}

// DeletePayment removes one payment of one bill of one family.
//
// A ledger row is an EVENT, and 090 deliberately has no updated_at: a
// correction is a new row, so "delete" (the payment never happened, or was
// recorded against the wrong bill) is the only edit this table can express.
// The bill's cache columns are NOT touched: they are the latest payment as
// every reader has it, and silently moving them here would change what bills
// report as paid without anyone recording a payment.
func (r *Repo) DeletePayment(ctx context.Context, id, billID, householdID uuid.UUID) error {
	tag, err := r.pool.Exec(ctx,
		`DELETE FROM bill_payments
		 WHERE id = $1 AND bill_id = $2 AND household_id = $3`,
		id, billID, householdID)
	if err != nil {
		return fmt.Errorf("delete bill payment: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrPaymentNotFound
	}
	return nil
}
