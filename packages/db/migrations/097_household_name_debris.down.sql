-- 097_household_name_debris.down.sql (HOME-OS-5996)
--
-- Renumbered 095 -> 097 on landing (#6015); see the up migration's header.
--
-- Reverses 097_household_name_debris.up.sql. Everything the repair wrote is
-- reversible, because the repair deliberately chose mechanisms that can be
-- undone:
--
--   * calendar — every entry 097 retired is un-retired: superseded_at/by/reason
--     go back to NULL, a calendar_changes 'create' row puts it back on a
--     CalDAV client's next sync, and the ctag bumps again. Only rows 097
--     itself retired are touched (superseded_reason = 'stranger_name'), so a
--     bill absorption or a duplicate retirement from 073/074 is left alone.
--
--   * documents — the rename is NOT reversed. The original name carried a
--     child's name who is not in the family; putting the debris back on a
--     downgrade is not a repair, and the down migration says so instead of
--     pretending. A downgrade returns the schema to 094 and reports the
--     renames it left in place (their ids were never recorded, so it counts
--     what would be reported now).
--
--   * every 097 function is dropped, and
--     superseded_reason goes back to 073's two values. Any row still holding
--     'stranger_name' would violate the restored CHECK, so the un-retire above
--     runs first: after this down migration no row carries that reason.
--
-- Runs in one transaction. Idempotent: down twice drops nothing twice.

BEGIN;

-- ---------------------------------------------------------------------------
-- A. Un-retire what 097 retired
-- ---------------------------------------------------------------------------

WITH mine AS (
    UPDATE calendar_objects co
       SET superseded_at = NULL,
           superseded_by = NULL,
           superseded_reason = NULL,
           updated_at = NOW()
     WHERE co.superseded_reason = 'stranger_name'
    RETURNING co.calendar_id, co.uid
), changes AS (
    INSERT INTO calendar_changes (calendar_id, event_uid, action)
    SELECT calendar_id, uid, 'create' FROM mine
)
UPDATE calendars cal SET ctag = gen_random_uuid()::text, updated_at = NOW()
 WHERE cal.id IN (SELECT calendar_id FROM mine);

-- ---------------------------------------------------------------------------
-- B. The check and the repair leave with the migration
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS repair_household_name_debris(UUID);
DROP FUNCTION IF EXISTS scrub_names_from_text(TEXT, TEXT[]);
DROP FUNCTION IF EXISTS person_text_mentions(TEXT, TEXT);
DROP FUNCTION IF EXISTS household_stray_names(UUID);
DROP FUNCTION IF EXISTS strip_person_ref(TEXT, TEXT);
DROP FUNCTION IF EXISTS household_stray_person_refs(UUID);
DROP FUNCTION IF EXISTS household_people_names(UUID);
DROP FUNCTION IF EXISTS household_known_names(UUID);
DROP FUNCTION IF EXISTS person_name_refs(TEXT);
DROP FUNCTION IF EXISTS person_ref_stop_words();

-- ---------------------------------------------------------------------------
-- C. superseded_reason goes back to 073's two values
-- ---------------------------------------------------------------------------

ALTER TABLE calendar_objects
    DROP CONSTRAINT calendar_objects_superseded_reason_check;
ALTER TABLE calendar_objects
    ADD CONSTRAINT calendar_objects_superseded_reason_check CHECK (
        (superseded_at IS NULL) = (superseded_reason IS NULL)
        AND (superseded_reason IS NULL
             OR superseded_reason IN ('matched_bill', 'duplicate'))
    );

COMMENT ON COLUMN calendar_objects.superseded_reason IS
    'Why the entry was retired: matched_bill (a bill with the same name and amount is the record) or duplicate. #4943';

-- Documents renamed by 097 are left renamed on purpose (see the header): a
-- downgrade must not put a stranger's name back on a family's paperwork.
COMMIT;
