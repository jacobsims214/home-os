"use client";

/**
 * A bill's payment history (#5514, migration 090) — the ledger, which was
 * never shown.
 *
 * WHY THIS EXISTS. Until now the bill page could only say what
 * `bills.paid_date` held: the LATEST payment, with no amount and no history.
 * Migration 090 created bill_payments (one row per payment: what was paid,
 * when, and which due cycle it settles), but nothing read it — a bill's earlier
 * payments were invisible and a payment recorded by mistake could not be
 * removed. This component is that read, with a delete on each row.
 *
 * WHAT IT DOES NOT DO: record a payment. That is the bill's mark-paid action
 * (and the MCP bill_pay), which writes the ledger AND the `bills` cache in one
 * transaction. A second writer here would be exactly what 090 refused to add.
 *
 * DELETING REMOVES THE LEDGER ROW ONLY. `bills.paid_date` stays what every
 * other reader sees, so the page keeps saying the bill is paid — and this panel
 * says so in words rather than implying the deletion un-paid it.
 *
 * A RECONSTRUCTED row (is_reconstructed, written by 090's backfill) is labelled:
 * it was inferred from a single paid_date, not observed, and letting it read as
 * a record is the precise lie the column exists to prevent.
 */

import { useState } from "react";
import { Button, Skeleton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconRefresh, IconTrash } from "@tabler/icons-react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useBillPayments, useDeleteBillPayment, type BillPayment } from "@/lib/bills/api";
import { formatMoney, fullDate } from "@/lib/bills/model";

const ICON_STROKE = 1.75;

export default function PaymentHistory({
  billId,
  canWrite,
  billAmount,
  enabled = true,
}: {
  billId: string;
  /** A viewer reads the history and gets no delete (decisions/2026-11-15-role-policy.md). */
  canWrite: boolean;
  /** The bill's amount, for "was this paid in full?" — null when there is none. */
  billAmount?: string | number | null;
  enabled?: boolean;
}) {
  const query = useBillPayments(billId, enabled);
  const remove = useDeleteBillPayment(billId);
  const [pending, setPending] = useState<BillPayment | null>(null);

  const payments = query.data?.data ?? [];

  const confirmDelete = () => {
    const p = pending;
    if (!p) return;
    remove.mutate(p.id, {
      onSuccess: () => {
        setPending(null);
        notifications.show({ message: "Payment removed from the history", color: "teal" });
      },
      onError: (err: Error) => {
        setPending(null);
        notifications.show({ title: "Couldn't remove it", message: err.message, color: "red" });
      },
    });
  };

  return (
    <section
      className="rounded-token-md border border-line bg-surface"
      aria-labelledby="payment-history-heading"
      data-testid="bill-payment-history"
    >
      <div className="flex min-h-12 items-center gap-2 px-4">
        <h3 className="m-0 flex-1 text-[15px] font-semibold text-ink-2" id="payment-history-heading">
          Payment history
        </h3>
        {payments.length > 0 && (
          <span className="text-[13px] tabular-nums text-ink-3">
            {payments.length === 1 ? "1 payment" : `${payments.length} payments`}
          </span>
        )}
      </div>

      {query.isLoading && (
        <div className="px-4 pb-3" role="status" aria-busy="true" aria-label="Loading payments">
          <Skeleton height={44} radius="sm" />
        </div>
      )}

      {/* A failed read is never an empty history: the two look identical and
          only one of them means "nothing was paid". */}
      {query.isError && (
        <div
          className="mx-4 mb-3 flex items-start gap-2 rounded-token-sm border border-warn-line bg-warn-bg p-3 text-[13px] text-warn-ink"
          role="alert"
          data-testid="bill-payment-history-error"
        >
          <IconAlertTriangle size={18} stroke={ICON_STROKE} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <b className="block font-semibold">The payment history didn&apos;t load</b>
            <p className="m-0 mt-0.5">It may be a connection problem. The bill itself is still shown above.</p>
            <Button
              variant="default"
              size="compact-sm"
              mt="xs"
              onClick={() => query.refetch()}
              leftSection={<IconRefresh size={14} stroke={ICON_STROKE} aria-hidden />}
            >
              Try again
            </Button>
          </div>
        </div>
      )}

      {query.isSuccess && payments.length === 0 && (
        <p className="m-0 px-4 pb-3 text-[13px] text-ink-3" data-testid="bill-payment-history-empty">
          No payments recorded yet.
        </p>
      )}

      {payments.length > 0 && (
        <ul className="m-0 list-none p-0" data-testid="bill-payment-list">
          {payments.map((p) => (
            <PaymentRow
              key={p.id}
              payment={p}
              billAmount={billAmount}
              canWrite={canWrite}
              onDelete={() => setPending(p)}
            />
          ))}
        </ul>
      )}

      <p className="m-0 px-4 pb-3 text-[12px] text-ink-3" data-testid="bill-payment-history-note">
        Every payment is kept, one row each — what was paid, when, and the due date it covered. Removing one deletes
        it from this history.
      </p>

      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        onConfirm={confirmDelete}
        title="Remove this payment?"
        message={
          pending
            ? `${formatMoney(pending.amount) ?? "A payment"} on ${fullDate(pending.paid_on)} will be removed from this bill's history. The bill's "last payment" line is not changed by this.`
            : ""
        }
        confirmLabel="Remove"
        loading={remove.isPending}
      />
    </section>
  );
}

/**
 * One payment. Three facts, in the order the question is asked — when, how
 * much, and which due cycle it covered — because "did we pay the October
 * mortgage, and when?" is the question the ledger exists to answer.
 */
function PaymentRow({
  payment,
  billAmount,
  canWrite,
  onDelete,
}: {
  payment: BillPayment;
  billAmount?: string | number | null;
  canWrite: boolean;
  onDelete: () => void;
}) {
  const amount = formatMoney(payment.amount);
  const covers = payment.paid_for_due_date
    ? `For the ${fullDate(payment.paid_for_due_date)} due date`
    : "No due cycle named";
  // A payment that differs from the bill is the one worth looking at ("the
  // payment that cleared at $341 when the bill says $314", 090's own example).
  // Only said when both figures exist.
  const owed = formatMoney(billAmount);
  const differs =
    payment.amount !== null && payment.amount !== "" && billAmount !== null && billAmount !== undefined && billAmount !== ""
      ? Number(payment.amount) !== Number(billAmount)
      : false;

  return (
    <li
      className="flex items-start gap-3 border-t border-line px-4 py-2.5"
      data-testid="bill-payment-row"
      data-payment-id={payment.id}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <b className="text-[14px] font-semibold tabular-nums text-ink" data-testid="bill-payment-amount">
            {amount ?? "Amount not recorded"}
          </b>
          <span className="text-[13px] tabular-nums text-ink-2" data-testid="bill-payment-date">
            {fullDate(payment.paid_on)}
          </span>
          {differs && owed && (
            <span className="rounded-token-sm bg-surface-2 px-1.5 py-0.5 text-[12px] text-ink-3">
              Bill is {owed}
            </span>
          )}
        </div>
        <p className="m-0 mt-0.5 text-[13px] leading-snug text-ink-3" data-testid="bill-payment-covers">
          {covers}
        </p>
        {(payment.is_reconstructed || payment.method || payment.note) && (
          <p className="m-0 mt-0.5 text-[12px] leading-snug text-ink-3" data-testid="bill-payment-meta">
            {payment.is_reconstructed && (
              <span data-testid="bill-payment-reconstructed">
                Rebuilt from the saved paid date — nobody recorded this payment directly.
              </span>
            )}
            {payment.is_reconstructed && (payment.method || payment.note) ? " · " : null}
            {payment.method ? <span>Paid by {payment.method}</span> : null}
            {payment.method && payment.note ? " · " : null}
            {payment.note ? <span>{payment.note}</span> : null}
          </p>
        )}
      </div>
      {canWrite && (
        <Button
          variant="subtle"
          color="gray"
          size="compact-sm"
          onClick={onDelete}
          aria-label={`Remove the payment of ${amount ?? "unknown amount"} on ${fullDate(payment.paid_on)}`}
          className="min-h-9 min-w-9 shrink-0"
          data-testid="bill-payment-delete"
        >
          <IconTrash size={16} stroke={ICON_STROKE} aria-hidden />
        </Button>
      )}
    </li>
  );
}
