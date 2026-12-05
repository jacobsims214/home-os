"use client";

/**
 * "What is this document filed against?" — and the way to change it (#6044).
 *
 * `files.entity_type` + `entity_id` is the one record a document belongs to.
 * The API wrote it only at upload until #6044, so a receipt filed against the
 * wrong car could not be corrected: it had to be deleted and re-uploaded,
 * losing its text, its provenance and its place in the family's history. This
 * control re-points the existing row instead.
 *
 * TWO STEPS, because "Bill" alone cannot become a `bill` row: the subject is a
 * (kind, id) pair, and a family has many bills. Pick the kind, then the record.
 * Choosing "The whole family" is a complete subject by itself — it is the most
 * common correction (a document that should not have been filed against
 * anything in particular) and needs no second step.
 *
 * The option lists are the API's own list endpoints (lib/documents/subjects.ts
 * records which) — this component invents no route and adds none. A kind whose
 * list this role may not read shows "none to choose from" rather than failing
 * the sheet; the family's documents are still editable.
 *
 * It does NOT move anything by itself: the form collects the choice and the
 * Save sends it with the rest of the patch, so one Save is one request and a
 * Cancel leaves the document where it was.
 */

import { Select, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import { useSubjectOptions } from "@/lib/documents/api";
import {
  SUBJECT_KINDS,
  SUBJECT_KIND_LABELS,
  SUBJECT_KIND_NOUNS,
  initialSubject,
  isSubjectKind,
  storedSubjectIsOffered,
  subjectOptionLabel,
  type SubjectKind,
} from "@/lib/documents/subjects";
import type { FileRecord } from "@/lib/types/api";

export interface SubjectChoice {
  kind: SubjectKind;
  id: string;
}

// The seed and the "can this build show the stored subject?" check are pure
// rules and live in lib/documents/subjects.ts with the rest; re-exported here
// so the page imports them from one place.
export { initialSubject, storedSubjectIsOffered };

export default function SubjectPicker({
  file,
  value,
  onChange,
  disabled,
}: {
  file: Pick<FileRecord, "entity_type" | "entity_id" | "household_id">;
  value: SubjectChoice;
  onChange: (next: SubjectChoice) => void;
  disabled?: boolean;
}) {
  // The record id and the kind are separate on purpose: changing the kind
  // clears the id (a vehicle id is not a property id), and the second Select
  // waits for a real choice rather than silently keeping the old one.
  const isFamily = value.kind === "household";
  const options = useSubjectOptions(value.kind, !isFamily);
  const rows = options.data ?? [];
  const [query, setQuery] = useState("");
  // A row whose stored kind this build does not offer (a document attached to a
  // credential). The picker cannot show "secret", so it would read as "The
  // whole family", which is wrong — say what is actually there instead.
  const storedOffered = storedSubjectIsOffered(file);

  // Every kind the picker offers has a list endpoint (asserted by
  // lib/documents/subjects.test.mjs), so the second Select is never a dead end.
  const noun = SUBJECT_KIND_NOUNS[value.kind];

  // Drop a stale id when the kind changes: a vehicle id sent as a property id
  // would be a 400 the person can't explain. The parent owns `value`, so this
  // reports the correction rather than holding a second copy of it.
  useEffect(() => {
    if (isFamily && value.id !== file.household_id) {
      onChange({ kind: "household", id: file.household_id });
    }
  }, [isFamily, value.id, file.household_id, onChange]);

  const selectData = rows.map((row) => ({
    value: row.id,
    label: subjectOptionLabel(value.kind, row),
  }));

  return (
    <div data-document-subject-picker>
      <Text size="sm" fw={500} mb={6}>
        Filed against
      </Text>
      <Text size="xs" mb={8} style={{ color: "var(--ink-3)", lineHeight: 1.45 }}>
        The record this document belongs to. Move it if it was filed against the wrong thing — the file, its text and
        its history stay as they are.
      </Text>
      {!storedOffered && (
        <Text size="xs" mb={8} style={{ color: "var(--warn-ink)", lineHeight: 1.45 }} data-document-subject-hidden>
          This document is filed against a record this screen doesn&apos;t show. Choosing something below will move it
          there.
        </Text>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1.4fr)", gap: 8 }}>
        <Select
          aria-label="What kind of record"
          data={SUBJECT_KINDS.map((k) => ({ value: k, label: SUBJECT_KIND_LABELS[k] }))}
          value={value.kind}
          allowDeselect={false}
          disabled={disabled}
          onChange={(kind) => {
            if (!isSubjectKind(kind)) return;
            setQuery("");
            // A new kind invalidates the id; the family is the one exception.
            onChange({ kind, id: kind === "household" ? file.household_id : "" });
          }}
          data-document-subject-kind
          classNames={{ input: "max-md:min-h-11 max-md:text-base" }}
        />
        <Select
          aria-label={`Which ${noun.one}`}
          placeholder={isFamily ? "—" : options.isLoading ? "Loading…" : `Choose a ${noun.one}`}
          data={selectData}
          value={isFamily ? file.household_id : value.id || null}
          searchable={selectData.length > 8}
          searchValue={query}
          onSearchChange={setQuery}
          disabled={disabled || isFamily}
          onChange={(id) => {
            if (!id) return;
            onChange({ kind: value.kind, id });
          }}
          nothingFoundMessage={`No ${noun.many} to choose from`}
          data-document-subject-record
          classNames={{ input: "max-md:min-h-11 max-md:text-base" }}
        />
      </div>
      {!isFamily && !options.isLoading && rows.length === 0 && (
        <Text size="xs" mt={6} style={{ color: "var(--ink-3)", lineHeight: 1.45 }} data-document-subject-hint>
          This family has no {noun.many} yet. Add one first, or leave the document filed against the whole family.
        </Text>
      )}
    </div>
  );
}
