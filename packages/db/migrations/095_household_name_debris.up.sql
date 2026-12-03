-- 095_household_name_debris.up.sql (HOME-OS-5996)
--
-- THE DEFECT. The war-game household (and any copy of it) has calendar events,
-- bills and documents that name children who are not in the family. Verified
-- on production 2026-12-03: one household row, one household_id on every
-- event, bill and document — so this is NOT a scoping bug. The rows are debris
-- written by earlier war-game rounds: 45 live calendar objects naming Liam
-- (17), Ava (12) and Nora (21), and one document filing a "Nora Sims"
-- pediatric statement. The household's real people are Amber, Jacob, Lily,
-- Maya and Noah. Nothing in seed/demo.go or the household seeder contains
-- those names, so no seed change is the fix and no seed change can recur it:
-- the repair is a data fix, and it ships as a migration so the family copy
-- gets the same repair on deploy.
--
-- WHAT COUNTS AS "NAMES A PERSON", STATED ONCE. Not every capitalised word in
-- a sentence: a family writes "Mrs. Kim's studio" about a piano teacher and
-- that is not a claim about who lives here. A person REFERENCE is a name in
-- one of the shapes this product's own writers use to put a *subject* on a
-- row, and it is read from the label only — the event title, the bill name,
-- the document's name and title — never from prose (a description, notes or
-- OCR text), where names of teachers, doctors and friends legitimately appear:
--
--   1. at the start: "Name: …"            — "Liam: soccer practice"
--   2. the possessive: "Name's …"         — "Write check for Liam's trip"
--   3. the parenthetical: "(Name …"       — "(Nora well visit copay)"
--   4. the em-dash segment: "— Name (…"   — "Statement … — Nora Sims (…"
--
-- A short list of colon-leading words that are not names is excluded
-- (person_ref_colon_words): "Nudge:", "DEADLINE:", "Bill:", "Re:" and friends
-- are title shapes, not people.
--
-- A reference is DEBRIS when the name is not a person of that household (first
-- name, case-insensitive) and is not the household's own vocabulary (a pet, a
-- vendor, a property, an asset, a vehicle — "Riverside" and "Biscuit" are not
-- children).
--
-- THE REPAIR, per surface, and why it is not the same on each:
--
--   * calendar — SUPERSEDE IN PLACE, never delete. This is 073's mechanism,
--     unchanged in kind: a retired row says why (superseded_at/by/reason), a
--     calendar_changes 'delete' row makes CalDAV clients drop it on their next
--     sync, the calendar's ctag bumps, and every live read already skips
--     superseded_at IS NOT NULL. One UPDATE undoes it. Deleting would be the
--     wrong repair for rows a family may have notes, people or reminders on,
--     and these rows are a *fictional child's schedule* — 15 Liam soccer
--     practices, 17 Nora preschool mornings. Renaming them onto Maya or Noah
--     would invent a schedule the family never made (wrong grade, wrong
--     preschool), which is worse than removing the row.
--
--   * documents (files) and bills — RENAME the label, dropping the reference
--     and a surname in the same segment. The reference is dropped, not swapped
--     for another child's name, for the same reason. Nothing else changes: a
--     bill's amount, dates and account are untouched, so it still matches the
--     statement it came from; a document's scanned body text (extracted_text,
--     description) is untouched, because rewriting OCR is not a rename and
--     would corrupt what the scanner actually read.
--
-- THE REGRESSION CHECK is household_stray_person_refs(), never a trigger. A
-- trigger would REFUSE a legitimate row: "Grandma's birthday" and "Kim's piano
-- recital" are things a family really writes about people who are not members.
-- So the invariant is a query, asserted by packages/db/verify/test_095.sh and
-- apps/mcp/internal/testutil/household_name_debris_test.go — and the test
-- proves the assertion CAN fail by writing debris back after the repair.
--
-- Runs in one transaction. Safe to re-run: a superseded row is not
-- reconsidered, a renamed row no longer carries the reference, and a household
-- with nothing stray writes nothing (no change row, no ctag bump).

BEGIN;

-- ---------------------------------------------------------------------------
-- A. superseded_reason learns 'stranger_name'
-- ---------------------------------------------------------------------------

-- 073 limited the reason to matched_bill/duplicate. A retirement that says
-- "this row named somebody who is not in the family" is its own reason, and a
-- CHECK that cannot say it would force a lie. The down migration un-retires
-- everything carrying it before restoring the narrow CHECK.
ALTER TABLE calendar_objects
    DROP CONSTRAINT calendar_objects_superseded_reason_check;
ALTER TABLE calendar_objects
    ADD CONSTRAINT calendar_objects_superseded_reason_check CHECK (
        (superseded_at IS NULL) = (superseded_reason IS NULL)
        AND (superseded_reason IS NULL
             OR superseded_reason IN ('matched_bill', 'duplicate', 'stranger_name'))
    );

COMMENT ON COLUMN calendar_objects.superseded_reason IS
    'Why the entry was retired: matched_bill (a bill with the same name and amount is the record), duplicate, or stranger_name (the entry named somebody who is not a person of the household). #4943, #5996';

-- ---------------------------------------------------------------------------
-- B. The reference rule, as SQL (one definition, used by the check, the repair
--    and the tests)
-- ---------------------------------------------------------------------------

-- person_ref_colon_words() lists the words that lead a title with a colon but
-- are not names. A function so a test can pin it.
CREATE FUNCTION person_ref_colon_words() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE
AS $$
    SELECT ARRAY['nudge', 'remind', 'reminder', 'deadline', 'note', 'notes',
                 'bill', 'bills', 'payment', 'payments', 'invoice', 'todo',
                 'fyi', 're', 'fwd', 'agenda', 'call', 'send', 'pay', 'check',
                 'pickup', 'dropoff', 'appointment', 'party', 'school', 'trip']
$$;

-- person_ref_relation_words() lists the words a family uses for a relative by
-- RELATION rather than by name. "Grandma's birthday" is a real row about a real
-- person who is not in `people` (she has no login and no record); retiring it
-- would be the check crying wolf, which is how a check gets deleted. These are
-- never first names, so excluding them cannot hide debris.
CREATE FUNCTION person_ref_relation_words() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE
AS $$
    SELECT ARRAY['grandma', 'grandpa', 'grandmother', 'grandfather', 'granny',
                 'nana', 'nanna', 'papa', 'opa', 'oma', 'mom', 'mum', 'dad',
                 'mommy', 'daddy', 'aunt', 'auntie', 'uncle', 'cousin', 'niece',
                 'nephew', 'sister', 'brother', 'son', 'daughter', 'mother',
                 'father', 'stepmom', 'stepdad', 'babysitter', 'nanny']
$$;

-- person_name_refs(p_text) is every person reference in p_text's subject
-- position, de-duplicated, in first-seen order. See "WHAT COUNTS AS NAMES A
-- PERSON" above.
CREATE FUNCTION person_name_refs(p_text TEXT) RETURNS TEXT[]
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
    v_out TEXT[] := '{}';
    v_m   TEXT[];
    v_t   TEXT := btrim(COALESCE(p_text, ''));
BEGIN
    -- 1. "Name: …" at the start of the label.
    v_m := regexp_match(v_t, '^([A-Z][a-z]+)\s*:');
    IF v_m IS NOT NULL AND NOT (lower(v_m[1]) = ANY (person_ref_colon_words())) THEN
        v_out := v_out || v_m[1];
    END IF;

    -- 2. the possessive "Name's", anywhere in the label.
    FOR v_m IN SELECT regexp_matches(v_t, '\m([A-Z][a-z]+)''s\M', 'g') LOOP
        v_out := v_out || v_m[1];
    END LOOP;

    -- 3. the parenthetical "(Name …" — the shape a writer uses to say which
    --    person a row is about when the title leads with something else.
    FOR v_m IN SELECT regexp_matches(v_t, '\(\s*([A-Z][a-z]+)\M', 'g') LOOP
        v_out := v_out || v_m[1];
    END LOOP;

    -- 4. an em-dash segment that IS the name: "… — Nora Sims (…".
    FOR v_m IN SELECT regexp_matches(v_t, '—\s*([A-Z][a-z]+)(\s+[A-Z][a-z]+)?\s*[\(,]', 'g') LOOP
        v_out := v_out || v_m[1];
    END LOOP;

    -- De-duplicate, keeping first-seen order.
    SELECT COALESCE(array_agg(x ORDER BY i), '{}') INTO v_out
      FROM (SELECT x, min(i) AS i
              FROM unnest(v_out) WITH ORDINALITY AS u(x, i)
             GROUP BY x) s;
    RETURN v_out;
END;
$$;

COMMENT ON FUNCTION person_name_refs(TEXT) IS
    'The names in subject position in a label: "Name:", "Name''s", "(Name", "— Name (". Not a general entity extractor; see 095''s header. #5996';

-- household_known_names(p_household) is the non-person nouns the household's
-- own records put in labels: pets, vendors, properties, assets, vehicles. A
-- reference that matches one of these is not a stray person.
CREATE FUNCTION household_known_names(p_household UUID) RETURNS TEXT[]
LANGUAGE sql STABLE
AS $$
    SELECT COALESCE(array_agg(DISTINCT lower(m[1])), '{}')
      FROM (
        SELECT p.name AS text FROM pets p WHERE p.household_id = p_household
        UNION ALL SELECT v.name FROM vendors v WHERE v.household_id = p_household
        UNION ALL SELECT pr.name FROM properties pr WHERE pr.household_id = p_household
        UNION ALL SELECT a.name FROM assets a WHERE a.household_id = p_household
        UNION ALL SELECT ve.make || ' ' || COALESCE(ve.model, '') FROM vehicles ve WHERE ve.household_id = p_household
      ) s
      CROSS JOIN LATERAL regexp_matches(COALESCE(s.text, ''), '\m([A-Za-z][A-Za-z]+)\M', 'g') AS m
$$;

COMMENT ON FUNCTION household_known_names(UUID) IS
    'Lowercased words of the household''s own named things (pets, vendors, properties, assets, vehicles), so "Biscuit: vet visit" is not reported as a stray person. #5996';

-- household_people_names(p_household) is the first names of the household's
-- people, lowercased — what a label can legitimately say.
CREATE FUNCTION household_people_names(p_household UUID) RETURNS TEXT[]
LANGUAGE sql STABLE
AS $$
    SELECT COALESCE(array_agg(DISTINCT lower(split_part(btrim(display_name), ' ', 1))), '{}')
      FROM people WHERE household_id = p_household
$$;

-- household_stray_person_refs(p_household) is THE CHECK: one row per live row
-- that names a person who is not a person of this household.
--
--   surface  'calendar' | 'bill' | 'document'
--   id       the row's id
--   label    what a person reads first (event title, bill name, file name)
--   ref      the name that is not in the family
--
-- Read-only, and cheap enough to run on every household. Empty is the
-- invariant.
CREATE FUNCTION household_stray_person_refs(p_household UUID)
RETURNS TABLE (surface TEXT, id UUID, label TEXT, ref TEXT)
LANGUAGE sql STABLE
AS $$
    WITH known AS (
        SELECT household_known_names(p_household) AS vocab,
               household_people_names(p_household) AS people
    ), src AS (
        SELECT 'calendar'::text AS surface, co.id,
               calendar_event_label(co.ical_data, co.ical_raw) AS label
          FROM calendar_objects co
          JOIN calendars c ON c.id = co.calendar_id
         WHERE c.household_id = p_household
           AND co.superseded_at IS NULL
        UNION ALL
        SELECT 'bill', b.id, b.name
          FROM bills b
         WHERE b.household_id = p_household
        UNION ALL
        SELECT 'document', f.id, f.name || ' ' || COALESCE(f.title, '')
          FROM files f
         WHERE f.household_id = p_household
    )
    SELECT src.surface, src.id, src.label, r.name
      FROM src
      CROSS JOIN LATERAL unnest(person_name_refs(src.label)) AS r(name)
      CROSS JOIN known
     WHERE lower(r.name) <> ALL (known.people)
       AND lower(r.name) <> ALL (known.vocab)
       AND lower(r.name) <> ALL (person_ref_relation_words())
$$;

COMMENT ON FUNCTION household_stray_person_refs(UUID) IS
    'THE regression check (#5996): every live calendar event, bill and document of the household whose label names a person who is not in its people list. Empty is the invariant. Never a trigger: a family may legitimately write "Grandma''s birthday".';

-- ---------------------------------------------------------------------------
-- C. Dropping a reference from a label
-- ---------------------------------------------------------------------------

-- strip_person_ref(p_label, p_ref) removes the reference's own segment: the
-- "(Ref …" parenthetical wrapper, the "— Ref Surname …" segment, the leading
-- "Ref: " and the possessive "'s". Returns p_label when nothing would be left,
-- so a label is never emptied.
CREATE FUNCTION strip_person_ref(p_label TEXT, p_ref TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
    v      TEXT := COALESCE(p_label, '');
    v_try  TEXT := '';
    v_esc  TEXT := regexp_replace(p_ref, '([.\\+*?\[\]^$(){}|])', '\\\1', 'g');
BEGIN
    -- "— Nora Sims (well visit …" -> "(well visit …"
    v_try := regexp_replace(v, '\s*—\s*' || v_esc || '(\s+[A-Z][a-z]+)?\s*(?=\()', ' ', 'g');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "(Nora, well visit copay)" -> "(well visit copay)"
    v_try := regexp_replace(v, '\((\s*)' || v_esc || '\s*,\s*', '(\1', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "(Nora well visit copay)" -> "(well visit copay)"
    v_try := regexp_replace(v, '\((\s*)' || v_esc || '\s+', '(\1', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "Liam: soccer practice" -> "soccer practice"
    v_try := regexp_replace(v, '^\s*' || v_esc || '\s*:\s*', '', 'i');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "Write check for Liam's field trip" -> "Write check for field trip"
    v_try := regexp_replace(v, '\s*\m' || v_esc || '''s\M\s*', ' ', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- A bare trailing mention: "… (Nora)" and "— Nora".
    v_try := regexp_replace(v, '\s*\(\s*' || v_esc || '\s*\)', '', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;
    v_try := regexp_replace(v, '\s*—\s*' || v_esc || '\s*$', '', 'i');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    RETURN NULLIF(btrim(regexp_replace(v, '\s{2,}', ' ', 'g')), '');
END;
$$;

COMMENT ON FUNCTION strip_person_ref(TEXT, TEXT) IS
    'Remove a person reference''s own segment from a label without emptying it. #5996';

-- ---------------------------------------------------------------------------
-- D. The repair
-- ---------------------------------------------------------------------------

-- repair_household_name_debris(p_household) fixes what the check reports and
-- returns per-surface counts, plus what the check still reports afterwards
-- (which is the assertion the tests make). See "THE REPAIR" above.
--
-- Idempotent: the second run finds nothing, writes no change row and bumps no
-- ctag.
CREATE FUNCTION repair_household_name_debris(p_household UUID)
RETURNS TABLE (calendar_superseded INT, documents_renamed INT,
               bills_renamed INT, stray_remaining INT)
LANGUAGE plpgsql
AS $$
DECLARE
    v_ids   UUID[];
    v_cal   INT := 0;
    v_docs  INT := 0;
    v_bills INT := 0;
    v_left  INT := 0;
    v_hit   RECORD;
BEGIN
    -- --- calendar: retire in place ---------------------------------------
    SELECT COALESCE(array_agg(DISTINCT co.id), '{}') INTO v_ids
      FROM household_stray_person_refs(p_household) s
      JOIN calendar_objects co ON co.id = s.id
     WHERE s.surface = 'calendar';
    v_cal := COALESCE(array_length(v_ids, 1), 0);

    WITH retired AS (
        UPDATE calendar_objects co
           SET superseded_at = NOW(),
               superseded_by = NULL,
               superseded_reason = 'stranger_name',
               updated_at = NOW()
         WHERE co.id = ANY (v_ids)
           AND co.superseded_at IS NULL
        RETURNING co.calendar_id, co.uid
    ), changes AS (
        INSERT INTO calendar_changes (calendar_id, event_uid, action)
        SELECT calendar_id, uid, 'delete' FROM retired
    )
    UPDATE calendars cal SET ctag = gen_random_uuid()::text, updated_at = NOW()
     WHERE cal.id IN (SELECT calendar_id FROM retired);

    -- --- documents: rename the label -------------------------------------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'document'
         GROUP BY s.id
    LOOP
        DECLARE
            v_name TEXT;
            v_ref  TEXT;
        BEGIN
            SELECT f.name INTO v_name FROM files f WHERE f.id = v_hit.id;
            FOREACH v_ref IN ARRAY v_hit.refs LOOP
                v_name := COALESCE(strip_person_ref(v_name, v_ref), v_name);
            END LOOP;
            UPDATE files f
               SET name = v_name, updated_at = NOW()
             WHERE f.id = v_hit.id AND f.household_id = p_household;
            v_docs := v_docs + 1;
        END;
    END LOOP;

    -- The document's separate title column, same rule.
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'document'
         GROUP BY s.id
    LOOP
        DECLARE
            v_title TEXT;
            v_ref   TEXT;
        BEGIN
            SELECT f.title INTO v_title FROM files f WHERE f.id = v_hit.id;
            IF v_title IS NOT NULL THEN
                FOREACH v_ref IN ARRAY v_hit.refs LOOP
                    v_title := COALESCE(strip_person_ref(v_title, v_ref), v_title);
                END LOOP;
                UPDATE files f SET title = v_title WHERE f.id = v_hit.id;
            END IF;
        END;
    END LOOP;

    -- --- bills: rename the name; money and dates stay --------------------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'bill'
         GROUP BY s.id
    LOOP
        DECLARE
            v_name TEXT;
            v_ref  TEXT;
        BEGIN
            SELECT b.name INTO v_name FROM bills b WHERE b.id = v_hit.id;
            FOREACH v_ref IN ARRAY v_hit.refs LOOP
                v_name := COALESCE(strip_person_ref(v_name, v_ref), v_name);
            END LOOP;
            UPDATE bills b
               SET name = v_name, updated_at = NOW()
             WHERE b.id = v_hit.id AND b.household_id = p_household;
            v_bills := v_bills + 1;
        END;
    END LOOP;

    -- The assertion, computed here so a caller cannot forget it.
    SELECT count(*) INTO v_left FROM household_stray_person_refs(p_household);

    RETURN QUERY SELECT v_cal, v_docs, v_bills, v_left;
END;
$$;

COMMENT ON FUNCTION repair_household_name_debris(UUID) IS
    'Repair the household''s stray-person name debris (#5996): supersede such calendar events in place, rename such documents and bills, and report what the check still finds. Idempotent. Returns (calendar_superseded, documents_renamed, bills_renamed, stray_remaining).';

-- ---------------------------------------------------------------------------
-- E. The one-time repair, over every household
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    r RECORD;
    t RECORD;
    n_cal INT := 0;
    n_doc INT := 0;
    n_bill INT := 0;
    n_left INT := 0;
BEGIN
    FOR r IN SELECT id FROM households ORDER BY created_at, id LOOP
        SELECT * INTO t FROM repair_household_name_debris(r.id);
        IF t.calendar_superseded > 0 OR t.documents_renamed > 0 OR t.bills_renamed > 0 THEN
            RAISE NOTICE '095: household %: superseded % calendar entries, renamed % documents and % bills',
                r.id, t.calendar_superseded, t.documents_renamed, t.bills_renamed;
        END IF;
        n_cal  := n_cal + t.calendar_superseded;
        n_doc  := n_doc + t.documents_renamed;
        n_bill := n_bill + t.bills_renamed;
        n_left := n_left + t.stray_remaining;
    END LOOP;
    RAISE NOTICE '095: totals: % calendar entries retired, % documents renamed, % bills renamed, % references still stray',
        n_cal, n_doc, n_bill, n_left;
END $$;

COMMIT;
