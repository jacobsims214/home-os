package bill

// The bill_payments API surface (#5514 / HOME-OS-6033), without a database.
//
// These tests cover the two things that can be wrong in the serialization and
// nowhere else:
//   - the AMOUNT is what was PAID, as a decimal string of dollars, and a
//     payment nobody recorded an amount for is null — never "0.00", because a
//     zero reads as "paid, and it cost nothing" (090);
//   - a row 090's backfill inferred says is_reconstructed, so an inferred
//     history can never read as a record.
//
// The repo's SQL (ListPayments / DeletePayment) needs the database and is
// covered by payments_db_test.go's shape; the list/delete handlers' tenant
// scoping is exercised by the same repo scope here, which is why DeletePayment
// takes the bill id and the household id rather than the payment id alone.
//
// Requires nothing: `go test ./internal/bill/ -run TestPaymentResponse`.

import (
	"encoding/json"
	"math/big"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
)

// numeric() lives in calendar_test.go: one helper for the package.

// TestPaymentResponseCarriesThePaidAmount pins the wire shape of one payment:
// the amount is a decimal string of dollars (not the bill's amount, and not
// pgx's mantissa — the #5297 bug), the dates are civil dates, and a payment
// with no recorded amount is null rather than a fabricated zero.
func TestPaymentResponseCarriesThePaidAmount(t *testing.T) {
	paidOn := time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC)
	covers := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	id := uuid.New()

	p := &Payment{
		ID:             id,
		Amount:         numeric(t, "1850.00"),
		PaidOn:         paidOn,
		PaidForDueDate: &covers,
		CreatedAt:      time.Date(2026, 11, 2, 9, 30, 0, 0, time.UTC),
	}
	got := toPaymentResponse(p)
	if got.Amount == nil || *got.Amount != "1850.00" {
		t.Errorf("amount = %v, want \"1850.00\" (dollars, exponent kept)", got.Amount)
	}
	if got.PaidOn != "2026-11-02" {
		t.Errorf("paid_on = %q, want \"2026-11-02\"", got.PaidOn)
	}
	if got.PaidForDueDate == nil || *got.PaidForDueDate != "2026-11-01" {
		t.Errorf("paid_for_due_date = %v, want \"2026-11-01\" — the due cycle it settles, not the next one", got.PaidForDueDate)
	}

	// No amount recorded: null, never "0.00".
	bare := toPaymentResponse(&Payment{ID: id, PaidOn: paidOn, Amount: pgtype.Numeric{}})
	if bare.Amount != nil {
		t.Errorf("amount = %v for a payment with no recorded amount, want null (unknown is not zero)", *bare.Amount)
	}
	if bare.PaidForDueDate != nil {
		t.Errorf("paid_for_due_date = %v for a bill with no schedule, want null", *bare.PaidForDueDate)
	}

	// On the wire, that is `"amount": null` and `"is_reconstructed": false`,
	// not an omitted field: the page distinguishes "no amount" from "absent".
	blob, err := json.Marshal(bare)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(blob, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if v, ok := decoded["amount"]; !ok || v != nil {
		t.Errorf("wire amount = %v (present=%v), want an explicit null", v, ok)
	}
	if v, ok := decoded["is_reconstructed"]; !ok || v != false {
		t.Errorf("wire is_reconstructed = %v (present=%v), want false", v, ok)
	}
}

// TestPaymentResponseLabelsAReconstruction is the honesty guard: a row 090's
// backfill invented from bills.paid_date must be marked, because after 090
// "what do we actually know about this bill" has exactly two answers and the
// page has to be able to tell them apart.
func TestPaymentResponseLabelsAReconstruction(t *testing.T) {
	p := &Payment{
		ID:              uuid.New(),
		Amount:          numeric(t, "314.00"),
		PaidOn:          time.Date(2026, 10, 2, 0, 0, 0, 0, time.UTC),
		IsReconstructed: true,
	}
	if got := toPaymentResponse(p); !got.IsReconstructed {
		t.Error("is_reconstructed = false for a row the backfill inferred; an inferred history must not read as a record")
	}
	// And a recorded payment is not marked, or the label means nothing.
	p.IsReconstructed = false
	if got := toPaymentResponse(p); got.IsReconstructed {
		t.Error("is_reconstructed = true for a payment somebody recorded")
	}
}

// TestPaymentAmountKeepsItsExponent is #5297's bug, pinned for the ledger:
// pgx stores 1850.00 as Int=185000, Exp=-2, and serialising the mantissa alone
// would send "185000" — $185,000 for a $1,850 mortgage, on the payment history
// as on the bill.
func TestPaymentAmountKeepsItsExponent(t *testing.T) {
	var n pgtype.Numeric
	n.Int = big.NewInt(185000)
	n.Exp = -2
	n.Valid = true
	got := toPaymentResponse(&Payment{Amount: n})
	if got.Amount == nil || *got.Amount != "1850.00" {
		t.Fatalf("amount = %v, want \"1850.00\": the mantissa alone reads as $185,000", got.Amount)
	}
}
