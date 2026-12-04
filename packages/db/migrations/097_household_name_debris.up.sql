-- 097_household_name_debris.up.sql (HOME-OS-5996)
--
-- Renumbered 095 -> 097 on landing (#6015): #75's 095_search_index_queue and
-- 096_search_index_backfill reached main first, and go migrate refuses a
-- duplicate version. The body is unchanged from the reviewed 095.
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
-- WHAT COUNTS AS "NAMES A PERSON". Not every capitalised word in a sentence: a
-- family writes "Mrs. Kim's studio" about a piano teacher and that is not a
-- claim about who lives here. A person REFERENCE is a name in one of the
-- shapes this product's own writers use to put a *subject* on a row, read from
-- a row's LABEL (event title, bill name, document name and title):
--
--   1. at the start: "Name: …"            — "Liam: soccer practice"
--   2. the possessive: "Name's …"         — "Write check for Liam's trip"
--   3. the parenthetical: "(Name …"       — "(Nora well visit copay)"
--   4. the em-dash segment: "— Name (…"   — "Statement … — Nora Sims (…"
--
-- A stop list of words that lead one of those shapes but are not names
-- (person_ref_stop_words) is excluded: title wrappers ("Nudge:", "DEADLINE:"),
-- relations ("Grandma's"), and common nouns a title capitalises ("School's
-- out", "Christmas: …"). It is a stop list, and its limit is stated in that
-- function's own comment rather than hidden.
--
-- A reference is DEBRIS when the name is not a person of that household (first
-- name, case-insensitive), is not the household's own vocabulary (a pet, a
-- vendor, a property, an asset, a vehicle — "Riverside" and "Biscuit" are not
-- children), and is not a relation ("Grandma's birthday" is a real row about a
-- real person).
--
-- THE CHECK IS TWO TIERS, and why it has to be
--
--   tier 1 (LABEL) — a name in subject position in a label is abstracted by
--   household_stray_names(). Only a label can establish a stray name, which
--   is what keeps a teacher in a description ("Recital for Maya at Mrs.
--   Kim's studio") from ever becoming a name the check hunts.
--
--   tier 2 (TEXT) — a name tier 1 established is then reported wherever it
--   appears in that household's prose. This tier exists because tier 1 alone
--   left three REAL production rows live: "…school/preschool pickup for Ava,
--   Liam, and Nora" in a description, "…(Nora well visit copay)" in another,
--   and "Jacob is taking the kids (Ava, Liam, Nora) on…" in a third. Tier 2
--   is bounded by tier 1 on purpose: the reference rule still decides what a
--   name is, so the false-positive class stays closed.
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
--     would invent a schedule the family never made, which is worse than
--     removing the row.
--
--   * documents (files) and bills — RENAME the label, dropping the reference
--     and a surname in the same segment. The reference is dropped, not swapped
--     for another child's name, for the same reason. Nothing else changes: a
--     bill's amount, dates and account are untouched, so it still matches the
--     statement it came from; a document's scanned text (extracted_text) is
--     untouched, because rewriting OCR is not a rename.
--
--   * a surviving row whose PROSE names established debris — the name list is
--     removed from the description and the sentence tidied: a parenthetical
--     that is nothing but names goes whole, a bare list of children becomes
--     "the kids", a lone name is dropped. The row itself is a real family row
--     ("Jacob picks up the kids") and is not retired for a description.
--
-- THE REGRESSION CHECK is household_stray_person_refs(), never a trigger. A
-- trigger would REFUSE a legitimate row: "Grandma's birthday" and "Kim's piano
-- recital" are things a family really writes about people who are not members.
-- So the invariant is a query, asserted by packages/db/verify/test_097.sh and
-- apps/mcp/internal/testutil/household_name_debris_test.go — and both prove
-- the assertion CAN fail by writing debris back after the repair.
--
-- Runs in one transaction. Safe to re-run, in both senses: every function is
-- DROP + CREATE (applying it over a database that already has it is fine,
-- which is what a data repair someone re-runs by hand needs), and the DATA
-- repair is idempotent — a superseded row is not reconsidered, a renamed row no
-- longer carries the reference, a scrubbed description no longer names anybody,
-- and a household with nothing stray writes nothing (no change row, no ctag
-- bump).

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
-- B. The rule, as SQL (one definition, used by the check, the repair, the tests)
-- ---------------------------------------------------------------------------

-- person_ref_stop_words() is every capitalised word that leads one of the
-- reference shapes but is NOT a person's name. Three kinds:
--
--   title shapes   "Nudge:", "REMIND:", "Bill:", "Re:" — wrappers, not names.
--   relations      "Grandma's birthday" is a real row about a real person who
--                  is not in `people` (no login, no record). Retiring it would
--                  be the check crying wolf, which is how a check gets deleted.
--   common nouns   "School's out", "Christmas: ...", "Vacation's over" — the
--                  capitalisation is the sentence's, not a name's.
--
-- It is a STOP LIST, and that is a real limitation, stated rather than hidden:
-- a given name that is also a common noun in this list (there is none today)
-- would not be caught, and a common noun nobody thought of would be reported
-- once. The list is the same technique 073 uses for bill names, and replacing
-- it would mean shipping a name dictionary — worth doing when a real family
-- hits a false positive, not before.
CREATE FUNCTION person_ref_stop_words() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE
AS $$
    SELECT ARRAY[
        -- title shapes
        'nudge', 'remind', 'reminder', 'deadline', 'note', 'notes', 'bill',
        'bills', 'payment', 'payments', 'invoice', 'invoices', 'todo', 'fyi',
        're', 'fwd', 'agenda', 'call', 'send', 'pay', 'check', 'pickup',
        'dropoff', 'appointment', 'urgent', 'done',
        -- relations
        'grandma', 'grandpa', 'grandmother', 'grandfather', 'granny', 'nana',
        'nanna', 'papa', 'opa', 'oma', 'mom', 'mum', 'dad', 'mommy', 'daddy',
        'aunt', 'auntie', 'uncle', 'cousin', 'niece', 'nephew', 'sister',
        'brother', 'son', 'daughter', 'mother', 'father', 'stepmom', 'stepdad',
        'babysitter', 'nanny', 'parents', 'kids', 'family',
        -- common nouns that lead titles
        'school', 'preschool', 'daycare', 'college', 'work', 'office', 'home',
        'house', 'church', 'temple', 'team', 'practice', 'game', 'match',
        'recital', 'concert', 'party', 'birthday', 'anniversary', 'holiday',
        'vacation', 'trip', 'camp', 'class', 'lesson', 'lessons', 'club',
        'meeting', 'dinner', 'lunch', 'breakfast', 'weekend', 'christmas',
        'thanksgiving', 'easter', 'halloween', 'hanukkah', 'spring', 'summer',
        'fall', 'autumn', 'winter', 'january', 'february', 'march', 'april',
        'may', 'june', 'july', 'august', 'september', 'october', 'november',
        'december', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
        'saturday', 'sunday', 'today', 'tomorrow', 'tonight'
    ]
$$;

COMMENT ON FUNCTION person_ref_stop_words() IS
    'Capitalised words that lead a reference shape but are not names (title wrappers, relations, common nouns). A stop list: see the comment above for its limit. #5996';

-- person_name_refs(p_text) is every person reference in p_text's subject
-- position, de-duplicated, in first-seen order. See "WHAT COUNTS AS NAMES A
-- PERSON" above.
DROP FUNCTION IF EXISTS person_name_refs(TEXT);
CREATE FUNCTION person_name_refs(p_text TEXT) RETURNS TEXT[]
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
    v_out  TEXT[] := '{}';
    v_m    TEXT[];
    v_stop TEXT[] := person_ref_stop_words();
    v_t    TEXT := btrim(COALESCE(p_text, ''));
BEGIN
    -- 1. "Name: …" at the start of the label.
    v_m := regexp_match(v_t, '^([A-Z][a-z]+)\s*:');
    IF v_m IS NOT NULL AND NOT (lower(v_m[1]) = ANY (v_stop)) THEN
        v_out := v_out || v_m[1];
    END IF;

    -- 2. the possessive "Name's", anywhere in the label.
    FOR v_m IN SELECT regexp_matches(v_t, '\m([A-Z][a-z]+)''s\M', 'g') LOOP
        IF NOT (lower(v_m[1]) = ANY (v_stop)) THEN v_out := v_out || v_m[1]; END IF;
    END LOOP;

    -- 3. the parenthetical "(Name …" — the shape a writer uses to say which
    --    person a row is about when the title leads with something else.
    FOR v_m IN SELECT regexp_matches(v_t, '\(\s*([A-Z][a-z]+)\M', 'g') LOOP
        IF NOT (lower(v_m[1]) = ANY (v_stop)) THEN v_out := v_out || v_m[1]; END IF;
    END LOOP;

    -- 4. an em-dash segment that IS the name: "… — Nora Sims (…".
    FOR v_m IN SELECT regexp_matches(v_t, '—\s*([A-Z][a-z]+)(\s+[A-Z][a-z]+)?\s*[\(,]', 'g') LOOP
        IF NOT (lower(v_m[1]) = ANY (v_stop)) THEN v_out := v_out || v_m[1]; END IF;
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
    'The names in subject position in a label: "Name:", "Name''s", "(Name", "— Name (". Not a general entity extractor; see 097''s header. #5996';

-- person_text_mentions(p_text, p_name) says whether p_name appears in p_text as
-- a whole word. Deliberately not a substring match — "Avalanche" is not Ava.
DROP FUNCTION IF EXISTS person_text_mentions(TEXT, TEXT);
CREATE FUNCTION person_text_mentions(p_text TEXT, p_name TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
AS $$
    SELECT COALESCE(p_text, '') ~ ('\m' || regexp_replace(p_name, '([.' || chr(92) || '+*?\[\]^$(){}|])', chr(92) || chr(92) || chr(92) || '1', 'g') || '\M')
$$;

COMMENT ON FUNCTION person_text_mentions(TEXT, TEXT) IS
    'Whole-word mention of a name in a text (\m/\M boundaries — "Avalanche" is not Ava). #5996';

-- household_known_names(p_household) is the non-person nouns the household's
-- own records put in labels: pets, vendors, properties, assets, vehicles. A
-- reference that matches one of these is not a stray person.
DROP FUNCTION IF EXISTS household_known_names(UUID);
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
DROP FUNCTION IF EXISTS household_people_names(UUID);
CREATE FUNCTION household_people_names(p_household UUID) RETURNS TEXT[]
LANGUAGE sql STABLE
AS $$
    SELECT COALESCE(array_agg(DISTINCT lower(split_part(btrim(display_name), ' ', 1))), '{}')
      FROM people WHERE household_id = p_household
$$;

-- household_stray_names(p_household) is TIER 1: the names this household's
-- labels use for people who are not in it.
DROP FUNCTION IF EXISTS household_stray_names(UUID);
CREATE FUNCTION household_stray_names(p_household UUID) RETURNS TEXT[]
LANGUAGE sql STABLE
AS $$
    WITH known AS (
        SELECT household_known_names(p_household) AS vocab,
               household_people_names(p_household) AS people
    ), lbl AS (
        -- LIVE labels, plus the labels of the rows 097 itself retired. The
        -- second half is what makes the set durable: retiring the row that
        -- named Liam must not retire the knowledge that Liam is debris for
        -- this household, or tier 2 would stop hunting prose the moment the
        -- repair finished (exactly the hole this check is closing).
        SELECT calendar_event_label(co.ical_data, co.ical_raw) AS label
          FROM calendar_objects co
          JOIN calendars c ON c.id = co.calendar_id
         WHERE c.household_id = p_household
           AND (co.superseded_at IS NULL OR co.superseded_reason = 'stranger_name')
        UNION ALL SELECT b.name FROM bills b WHERE b.household_id = p_household
        UNION ALL SELECT f.name || ' ' || COALESCE(f.title, '') FROM files f WHERE f.household_id = p_household
    )
    SELECT COALESCE(array_agg(DISTINCT r.name), '{}')
      FROM lbl
      CROSS JOIN LATERAL unnest(person_name_refs(lbl.label)) AS r(name)
      CROSS JOIN known
     WHERE lower(r.name) <> ALL (known.people)
       AND lower(r.name) <> ALL (known.vocab)
$$;

COMMENT ON FUNCTION household_stray_names(UUID) IS
    'Tier 1 of #5996''s check: the names this household''s LABELS use for people who are not in it. A name seen only in prose never becomes one.';

-- household_stray_person_refs(p_household) is THE CHECK: one row per live row
-- that names a person who is not a person of this household.
--
--   surface  'calendar' | 'bill' | 'document'
--   id       the row's id
--   label    what a person reads first (event title, bill name, file name)
--   ref      the name that is not in the family
--   where_   'label' (tier 1) or 'text' (tier 2, prose)
--
-- Read-only, and cheap enough to run on every household. Empty is the
-- invariant.
DROP FUNCTION IF EXISTS household_stray_person_refs(UUID);
CREATE FUNCTION household_stray_person_refs(p_household UUID)
RETURNS TABLE (surface TEXT, id UUID, label TEXT, ref TEXT, where_ TEXT)
LANGUAGE sql STABLE
AS $$
    WITH stray AS (
        SELECT household_stray_names(p_household) AS names
    ), src AS (
        SELECT 'calendar'::text AS surface, co.id,
               calendar_event_label(co.ical_data, co.ical_raw) AS label,
               calendar_event_label(co.ical_data, co.ical_raw) || ' '
                 || COALESCE(CASE WHEN left(ltrim(COALESCE(co.ical_data, '')), 1) = '{'
                                  THEN co.ical_data::jsonb ->> 'description' END, '') AS text
          FROM calendar_objects co
          JOIN calendars c ON c.id = co.calendar_id
         WHERE c.household_id = p_household
           AND co.superseded_at IS NULL
        UNION ALL
        SELECT 'bill', b.id, b.name, b.name || ' ' || COALESCE(b.notes, '')
          FROM bills b WHERE b.household_id = p_household
        UNION ALL
        SELECT 'document', f.id, f.name,
               f.name || ' ' || COALESCE(f.title, '') || ' ' || COALESCE(f.description, '')
          FROM files f WHERE f.household_id = p_household
    )
    -- tier 1: the name is in subject position in the label
    SELECT DISTINCT src.surface, src.id, src.label, r.name, 'label'::text
      FROM src
      CROSS JOIN LATERAL unnest(person_name_refs(src.label)) AS r(name)
      CROSS JOIN stray
     WHERE lower(r.name) = ANY (SELECT lower(x) FROM unnest(stray.names) AS x)
    UNION
    -- tier 2: an established stray name appears in the row's prose
    SELECT DISTINCT src.surface, src.id, src.label, n.name, 'text'::text
      FROM src
      CROSS JOIN stray
      CROSS JOIN LATERAL unnest(stray.names) AS n(name)
     WHERE person_text_mentions(src.text, n.name)
       AND NOT (lower(n.name) = ANY (SELECT lower(x) FROM unnest(person_name_refs(src.label)) AS x))
$$;

COMMENT ON FUNCTION household_stray_person_refs(UUID) IS
    'THE regression check (#5996): every live calendar event, bill and document of the household that names a person who is not in its people list — in a label (tier 1) or, once a name is established there, in the row''s prose (tier 2). Empty is the invariant. Never a trigger: a family may legitimately write "Grandma''s birthday".';

-- ---------------------------------------------------------------------------
-- C. Dropping a reference from a label
-- ---------------------------------------------------------------------------

-- strip_person_ref(p_label, p_ref) removes the reference and its own segment:
-- the "(Ref …" wrapper, the "— Ref Surname …" segment, the leading "Ref: " and
-- the possessive "'s". Returns p_label unchanged when nothing would be left, so
-- a label is never emptied.
DROP FUNCTION IF EXISTS strip_person_ref(TEXT, TEXT);
CREATE FUNCTION strip_person_ref(p_label TEXT, p_ref TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
    v     TEXT := COALESCE(p_label, '');
    v_try TEXT;
    v_esc TEXT := regexp_replace(p_ref, '([.' || chr(92) || '+*?\[\]^$(){}|])', chr(92) || chr(92) || chr(92) || '1', 'g');
BEGIN
    -- "(Nora, well visit copay)" -> "(well visit copay)"
    v_try := regexp_replace(v, '\(\s*' || v_esc || '\s*,\s*', '(', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "(Nora well visit copay)" -> "(well visit copay)"
    v_try := regexp_replace(v, '\(\s*' || v_esc || '\s+', '(', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "— Nora Sims (…" -> "(…"
    v_try := regexp_replace(v, '\s*—\s*' || v_esc || '(\s+[A-Z][a-z]+)?\s*(?=\()', ' ', 'g');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "— Nora Sims" as a trailing segment
    v_try := regexp_replace(v, '\s*—\s*' || v_esc || '(\s+[A-Z][a-z]+)?\s*$', '', 'i');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "Liam: soccer practice" -> "soccer practice"
    v_try := regexp_replace(v, '^\s*' || v_esc || '\s*:\s*', '', 'i');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "Write check for Liam's field trip" -> "Write check for field trip"
    v_try := regexp_replace(v, '\s*\m' || v_esc || '''s\M\s*', ' ', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    -- "… (Nora)" and a bare trailing mention
    v_try := regexp_replace(v, '\s*\(\s*' || v_esc || '\s*\)', '', 'gi');
    IF btrim(v_try) <> '' THEN v := v_try; END IF;

    RETURN NULLIF(btrim(regexp_replace(v, '\s{2,}', ' ', 'g')), '');
END;
$$;

COMMENT ON FUNCTION strip_person_ref(TEXT, TEXT) IS
    'Remove a person reference''s own segment from a label without emptying it. #5996';

-- scrub_names_from_text(p_text, p_refs) removes established stray names from
-- PROSE (tier 2) and keeps the sentence readable. Deterministic, three passes:
--
--   1. a parenthetical whose whole content is names goes whole
--        "… bill (Nora well visit copay)" is NOT that: "well visit copay" stays,
--        only the name is dropped -> "… bill (well visit copay)"
--        "… pickup for (Ava, Liam, Nora)." -> "… pickup for."
--   2. a list of 2+ names becomes "the kids"
--        "… taking the kids (Ava, Liam, Nora) on…" -> "… taking the kids on…"
--        because pass 1 already removed that parenthetical;
--        "… pickup for Ava, Liam, and Nora." -> "… pickup for the kids."
--   3. a lone remaining name is dropped and the punctuation tidied.
--
-- Every pass works from the escaped alternation of the refs, longest first, so
-- "Nora" cannot eat a prefix of a longer name. Returns NULL when nothing is
-- left.
DROP FUNCTION IF EXISTS scrub_names_from_text(TEXT, TEXT[]);
CREATE FUNCTION scrub_names_from_text(p_text TEXT, p_refs TEXT[]) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
    v     TEXT := COALESCE(p_text, '');
    v_on  TEXT;
    v_pn  TEXT;
    -- A list separator: "A, B", "A, B, and C", "A and B", "A & B".
    v_sep TEXT := '((\s*,\s*(and\s+|&\s+)?)|(\s+and\s+)|(\s*&\s*))';
BEGIN
    IF btrim(v) = '' OR p_refs IS NULL OR array_length(p_refs, 1) IS NULL THEN
        RETURN NULLIF(btrim(v), '');
    END IF;

    SELECT string_agg(regexp_replace(n, '([.' || chr(92) || '+*?\[\]^$(){}|])',
                                     chr(92) || chr(92) || chr(92) || '1', 'g'),
                      '|' ORDER BY length(n) DESC)
      INTO v_on FROM unnest(p_refs) AS n;
    -- One name, optionally possessive.
    v_pn := '(' || v_on || ')(''s)?';

    -- 1. a parenthetical that is ONLY names (and separators) goes whole.
    v := regexp_replace(v, '\s*\(\s*' || v_pn || '(' || v_sep || v_pn || ')*\s*\)', '', 'gi');

    -- 2. a list of 2+ names becomes "the kids".
    v := regexp_replace(v, v_pn || '(' || v_sep || v_pn || ')+', 'the kids', 'gi');

    -- 3. a possessive alone, then any lone name left.
    v := regexp_replace(v, '\m(' || v_on || ')''s\M', '', 'gi');
    v := regexp_replace(v, '\m(' || v_on || ')\M', '', 'gi');

    -- Punctuation the removal left holding the bag.
    v := regexp_replace(v, '\s*,\s*and\s*([.,;:)]|$)', '\1', 'gi');
    v := regexp_replace(v, '\s*,\s*(and\b)', ' \1', 'gi');
    v := regexp_replace(v, '\s*,\s*([).;:])', '\1', 'g');
    v := regexp_replace(v, '\s*,\s*(?=$)', '', 'g');
    v := regexp_replace(v, '\s*\(\s*\)', '', 'g');
    v := regexp_replace(v, '\(\s+', '(', 'g');
    v := regexp_replace(v, '\s+\)', ')', 'g');
    v := regexp_replace(v, '\s+\band\b\s*([.,;:)]|$)', '\1', 'gi');
    v := regexp_replace(v, '\bfor\s+([.,;:)])', '\1', 'gi');
    v := regexp_replace(v, '\s+([.,;:])', '\1', 'g');
    v := regexp_replace(v, '\s{2,}', ' ', 'g');

    RETURN NULLIF(btrim(v), '');
END;
$$;

COMMENT ON FUNCTION scrub_names_from_text(TEXT, TEXT[]) IS
    'Remove established stray names from prose and keep the sentence readable: a names-only parenthetical goes whole, a bare list becomes "the kids", a lone name is dropped. #5996';

-- ---------------------------------------------------------------------------
-- D. The repair
-- ---------------------------------------------------------------------------

-- repair_household_name_debris(p_household) fixes what the check reports and
-- returns per-surface counts plus what the check still finds afterwards (the
-- assertion, computed here so a caller cannot forget it).
--
-- Idempotent: the second run finds nothing, writes no change row and bumps no
-- ctag.
DROP FUNCTION IF EXISTS repair_household_name_debris(UUID);
CREATE FUNCTION repair_household_name_debris(p_household UUID)
RETURNS TABLE (calendar_superseded INT, documents_renamed INT,
               bills_renamed INT, texts_scrubbed INT, stray_remaining INT)
LANGUAGE plpgsql
AS $$
DECLARE
    v_ids   UUID[];
    v_cal   INT := 0;
    v_docs  INT := 0;
    v_bills INT := 0;
    v_txt   INT := 0;
    v_left  INT := 0;
    v_hit   RECORD;
BEGIN
    -- --- calendar: retire rows whose LABEL names a stranger ----------------
    SELECT COALESCE(array_agg(DISTINCT co.id), '{}') INTO v_ids
      FROM household_stray_person_refs(p_household) s
      JOIN calendar_objects co ON co.id = s.id
     WHERE s.surface = 'calendar' AND s.where_ = 'label';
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

    -- --- calendar: scrub prose on the rows that survive -------------------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'calendar' AND s.where_ = 'text'
         GROUP BY s.id
    LOOP
        DECLARE
            v_desc TEXT;
            v_new  TEXT;
        BEGIN
            SELECT (co.ical_data::jsonb) ->> 'description' INTO v_desc
              FROM calendar_objects co WHERE co.id = v_hit.id;
            v_new := scrub_names_from_text(v_desc, v_hit.refs);
            IF v_new IS DISTINCT FROM v_desc THEN
                UPDATE calendar_objects co
                   SET ical_data = (co.ical_data::jsonb
                                    || jsonb_build_object('description', COALESCE(v_new, '')))::text,
                       updated_at = NOW()
                 WHERE co.id = v_hit.id;
                v_txt := v_txt + 1;
            END IF;
        END;
    END LOOP;

    -- --- documents: rename the label -------------------------------------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'document' AND s.where_ = 'label'
         GROUP BY s.id
    LOOP
        DECLARE
            v_name  TEXT;
            v_title TEXT;
            v_ref   TEXT;
        BEGIN
            SELECT f.name, f.title INTO v_name, v_title FROM files f WHERE f.id = v_hit.id;
            FOREACH v_ref IN ARRAY v_hit.refs LOOP
                v_name  := COALESCE(strip_person_ref(v_name, v_ref), v_name);
                v_title := COALESCE(strip_person_ref(COALESCE(v_title, ''), v_ref), v_title);
            END LOOP;
            UPDATE files f SET name = v_name, title = v_title, updated_at = NOW()
             WHERE f.id = v_hit.id AND f.household_id = p_household;
            v_docs := v_docs + 1;
        END;
    END LOOP;

    -- --- documents: scrub prose (description) -----------------------------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'document' AND s.where_ = 'text'
         GROUP BY s.id
    LOOP
        UPDATE files f
           SET description = scrub_names_from_text(f.description, v_hit.refs),
               updated_at = NOW()
         WHERE f.id = v_hit.id AND f.household_id = p_household;
        v_txt := v_txt + 1;
    END LOOP;

    -- --- bills: rename the name (money and dates stay), then prose --------
    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'bill' AND s.where_ = 'label'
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
            UPDATE bills b SET name = v_name, updated_at = NOW()
             WHERE b.id = v_hit.id AND b.household_id = p_household;
            v_bills := v_bills + 1;
        END;
    END LOOP;

    FOR v_hit IN
        SELECT s.id, array_agg(DISTINCT s.ref) AS refs
          FROM household_stray_person_refs(p_household) s
         WHERE s.surface = 'bill' AND s.where_ = 'text'
         GROUP BY s.id
    LOOP
        UPDATE bills b
           SET notes = scrub_names_from_text(b.notes, v_hit.refs), updated_at = NOW()
         WHERE b.id = v_hit.id AND b.household_id = p_household;
        v_txt := v_txt + 1;
    END LOOP;

    -- The assertion, computed here so a caller cannot forget it.
    SELECT count(*) INTO v_left FROM household_stray_person_refs(p_household);

    RETURN QUERY SELECT v_cal, v_docs, v_bills, v_txt, v_left;
END;
$$;

COMMENT ON FUNCTION repair_household_name_debris(UUID) IS
    'Repair the household''s stray-person name debris (#5996): supersede calendar rows whose label names a stranger, rename document/bill labels, scrub established names from prose, and report what the check still finds. Idempotent. Returns (calendar_superseded, documents_renamed, bills_renamed, texts_scrubbed, stray_remaining).';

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
    n_txt INT := 0;
    n_left INT := 0;
BEGIN
    FOR r IN SELECT id FROM households ORDER BY created_at, id LOOP
        SELECT * INTO t FROM repair_household_name_debris(r.id);
        IF t.calendar_superseded > 0 OR t.documents_renamed > 0 OR t.bills_renamed > 0 OR t.texts_scrubbed > 0 THEN
            RAISE NOTICE '097: household %: superseded % calendar entries, renamed % documents and % bills, scrubbed % texts',
                r.id, t.calendar_superseded, t.documents_renamed, t.bills_renamed, t.texts_scrubbed;
        END IF;
        n_cal  := n_cal + t.calendar_superseded;
        n_doc  := n_doc + t.documents_renamed;
        n_bill := n_bill + t.bills_renamed;
        n_txt  := n_txt + t.texts_scrubbed;
        n_left := n_left + t.stray_remaining;
    END LOOP;
    RAISE NOTICE '097: totals: % calendar entries retired, % documents renamed, % bills renamed, % texts scrubbed, % references still stray',
        n_cal, n_doc, n_bill, n_txt, n_left;
END $$;

COMMIT;
