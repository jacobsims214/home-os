"use client";

/**
 * The colour picker on a person's page (#6030): the same eight names the
 * Members page offers, reachable for a person WHO HAS NO LOGIN.
 *
 * WHY IT LIVES HERE. `PATCH /api/v1/people/{id}` (people.set_color, #4821) has
 * existed since migration 071 and `useSetColor()` has one caller — the Members
 * page — which lists `FROM memberships JOIN users` (household/repo.go:210-218).
 * A child, a grandparent or the nanny has no membership, so their person row
 * never appears there and their colour was unreachable in the UI at all, even
 * though people.color is NOT NULL and draws their avatar here. This is the one
 * field of the record that had a view but no edit.
 *
 * WHY A DIALOG AND NOT AN EDIT-MODE FIELD. The colour is not part of
 * PersonInput: `PUT /people/{id}` replaces the text fields and deliberately
 * leaves the colour alone (repo.go, PersonInput's comment), so it is not in the
 * form body and has no business inside Save. It has its own route, its own
 * policy action and its own record rule: a manager may recolour anyone, a
 * family_member only their own record, and a person with no login is never
 * "you" — `canSetColorFor` decides that, and the API enforces it (403
 * otherwise), so this dialog is never drawn for a pick that would be refused.
 *
 * ACCESSIBILITY. A radiogroup of eight buttons: each has a visible name
 * (`PALETTE_LABELS`) beside its disc, so nothing is conveyed by colour alone
 * and a screen reader hears "Violet, selected". Every target is at least 44 px
 * tall on a phone and the picker is keyboard-operable as a radio group.
 */

import { useState } from "react";
import { Button } from "@mantine/core";
import { ResponsiveModal, ResponsiveModalActions } from "@/components/ui";
import { PALETTE, PALETTE_LABELS, isPaletteColor, paletteVar, type PaletteColor } from "@/lib/members/roles";

export default function PersonColorDialog({
  personName,
  current,
  saving,
  onClose,
  onSave,
}: {
  personName: string;
  /** The stored colour, or null/unknown (the avatar then falls back). */
  current: string | null | undefined;
  saving: boolean;
  onClose: () => void;
  onSave: (color: PaletteColor) => void;
}) {
  const [picked, setPicked] = useState<PaletteColor>(isPaletteColor(current) ? current : "cyan");
  const unchanged = picked === current;
  const firstName = personName.trim().split(/\s+/)[0] || "This person";

  return (
    <ResponsiveModal opened onClose={onClose} title={`Colour for ${personName}`} size="sm">
      <p className="mt-0 mb-3 text-sm text-ink-3">
        {firstName}&apos;s colour marks their avatar here, and their events on the calendar and on lists.
      </p>
      <div
        role="radiogroup"
        aria-label="Colour"
        data-person-color-swatches
        className="mb-3 grid grid-cols-4 gap-2.5 sm:grid-cols-8"
      >
        {PALETTE.map((name) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={picked === name}
            className={
              "flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-token-sm border bg-surface px-1 py-2.5 transition-colors " +
              "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
              (picked === name
                ? "border-accent bg-accent-soft shadow-[0_0_0_1px_var(--accent)]"
                : "border-line hover:border-ink-3")
            }
            onClick={() => setPicked(name)}
            disabled={saving}
            data-color-swatch={name}
          >
            <span
              aria-hidden
              className="size-6 shrink-0 rounded-full"
              style={{ background: paletteVar(name) ?? undefined }}
            />
            <span className="text-[11px] font-semibold leading-none text-ink-2">{PALETTE_LABELS[name]}</span>
          </button>
        ))}
      </div>
      <ResponsiveModalActions>
        <Button variant="default" onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={() => onSave(picked)} loading={saving} disabled={unchanged} data-color-save>
          Save colour
        </Button>
      </ResponsiveModalActions>
    </ResponsiveModal>
  );
}
