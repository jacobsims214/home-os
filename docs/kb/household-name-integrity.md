# Household name integrity: the debris repair (095) and its check

Written 2026-12-03 for HOME-OS-5996. **This file is the KB doc body** — if
`amp_kb_write` was unreachable when the ticket completed, copy it into the
project KB at `architecture/household-name-integrity.md`.

## The defect, and what it was NOT

Calendar events, bills and documents in the war-game household named children
who are not in the family. Verified on production 2026-12-03: **one household
row, one `household_id` on every event, bill and document** — so this was never
a scoping bug. The rows were debris written by earlier war-game rounds, and
`seed/demo.go` / `tools/wargame/seed/household.py` never contain those names,
so no seed change could be the fix or could recur it.

Production counts on `Sims Family (war game)` (people = Amber/Jacob/Lily/Maya/Noah):

| name | calendar rows | bills | documents |
|---|---|---|---|
| Liam | 17 | 0 | 0 |
| Ava  | 12 | 0 | 0 |
| Nora | 21 | 0 | 1 |

After 095 ran: 43 rows retired (Liam 15, Ava 10, Nora 18), 1 document renamed,
3 descriptions scrubbed, check = 0.

## The rule: what counts as a *name*

Not every capitalised word. A **person reference** is a name in one of the
shapes this product's own writers use to put a *subject* on a row, read from a
row's **label** (event title, bill name, document name and title):

1. at the start — `"Liam: soccer practice"`
2. possessive — `"Write check for Liam's field trip"`
3. parenthetical — `"Pay … — $35 (Nora well visit copay)"`
4. em-dash segment — `"Statement … — Nora Sims (well visit copay)"`

Minus a **stop list** (`person_ref_stop_words()`) of title wrappers
(`Nudge:`, `DEADLINE:`, `Re:`), relations (`Grandma's`), and common nouns a
title capitalises (`School's out`, `Christmas: tree + lights`, `May`).

> **The stop list is a real limitation, stated not hidden.** A given name that
> is also a common noun in the list would be missed; a common noun nobody
> thought of gets reported once. It is the same technique 073 uses for bill
> names. Replacing it means shipping a name dictionary — worth doing when a
> real family hits a false positive, not before.

## The check is TWO TIERS, and why it has to be

`household_stray_person_refs(household)` returns
`(surface, id, label, ref, where_)`.

- **Tier 1 — `where_ = 'label'`.** A name in subject position in a label.
  **Only a label can establish a stray name.** This is what keeps a teacher in
  a description — `"Recital for Maya at Mrs. Kim's studio"` — from ever becoming
  a name the check hunts.
- **Tier 2 — `where_ = 'text'`.** A name tier 1 established is reported wherever
  it appears in that household's prose.

Tier 2 exists because **the first version of this check was label-only, and it
left three real production rows live** naming the children only in their
descriptions:

- `Jacob: picks up the kids…` → "…pickup for Ava, Liam, and Nora."
- `Nudge: pay Riverside Pediatrics…` → "…(Nora well visit copay)…"
- `Thanksgiving prep grocery run` → "…taking the kids (Ava, Liam, Nora) on…"

Tier 2 is bounded by tier 1 on purpose: the reference rule still decides what a
name is, so the false-positive class stays closed.

**The established set is durable.** `household_stray_names()` reads live labels
**and the labels of rows 095 itself retired** (`superseded_reason =
'stranger_name'`). Without that second half, retiring the row that named Liam
retired the knowledge that Liam is debris — and tier 2 stopped hunting prose
the moment the repair finished, which is exactly the hole it exists to close.

## The repair: never a delete, and different per surface

- **calendar — supersede in place**, 073's mechanism unchanged in kind:
  `superseded_at/by/reason = 'stranger_name'`, a `calendar_changes 'delete'`
  per row, a ctag bump so CalDAV clients drop it. Every live read already skips
  `superseded_at IS NOT NULL`. **One UPDATE undoes it.** Deleting is the wrong
  repair for rows a family may have notes, people or reminders on — and these
  rows are a *fictional child's schedule* (15 Liam soccer practices, 17 Nora
  preschool mornings). Renaming them onto Maya or Noah would invent a schedule
  the family never made.
- **documents / bills — rename the label**, dropping the reference and a
  surname in the same segment (`… statement 2026-11-10 (well visit copay).txt`).
  The reference is **dropped, not swapped** for another child, for the same
  reason. A bill keeps its amount and dates (so it still matches its
  statement); a document keeps its scanned `extracted_text` — rewriting OCR is
  not a rename.
- **prose on a surviving row — scrub**: a names-only parenthetical goes whole,
  a bare list of children becomes `"the kids"`, a lone name is dropped,
  punctuation tidied. A row that names a child only in its description is a
  **real family row** (`"Jacob picks up the kids"`) and is never retired.

## Gotchas

- **A "fix" that is not re-runnable is not a fix for a data problem.** Every
  095 function is `DROP` + `CREATE`, so the up migration applies over a database
  that already has it. A hand re-run is the normal case for a data repair; a
  `CREATE FUNCTION … already exists` failure wastes the run.
- **073's `superseded_reason` CHECK had to grow** `'stranger_name'`. The down
  migration un-retires everything carrying it *before* restoring the narrow
  CHECK, or the constraint would refuse its own rows.
- **`cannot execute INSERT in a read-only transaction`** means you are on
  `home-os-postgres-1` (a read-only replica). The primary is
  `kubectl -n home-os get cluster home-os-postgres -o jsonpath='{.status.currentPrimary}'`.
- **A migration is not the deploy.** 095 was applied by hand to production for
  this ticket; the migration also runs on the next deploy, and is a no-op then.
- `TestPeople041_EntityKindPerson` fails on `amp-5996` (a `058_same_family_fks`
  down-migration dependency) **without** 095's files too — pre-existing.

## Files

- `packages/db/migrations/095_household_name_debris.{up,down}.sql`
- `packages/db/verify/test_095.sh` — real PG16, production titles verbatim,
  up/down/up, re-run no-op, and the check failing on re-injected debris
- `apps/mcp/internal/testutil/household_name_debris_test.go` — the same invariant
  as a Go test, including the "check can fail" subtest
- PR #77, base `feat/family-hub`
