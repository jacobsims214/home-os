#!/bin/bash
# 097_household_name_debris — the repair and THE CHECK, against real
# PostgreSQL 16 with every earlier migration applied, on the real production
# titles (#5996).
#
#   initdb -D /tmp/pg5996 -U postgres --auth=trust
#   pg_ctl -D /tmp/pg5996 -o "-p 55496 -k /tmp -c listen_addresses=127.0.0.1" start
#   PGPORT=55496 ./packages/db/verify/test_097.sh
#
# What it proves, in order:
#   1. 001..094 applies, and the debris is REAL on it: a household whose real
#      people are Amber/Jacob/Lily/Maya/Noah carries calendar events, a bill and
#      a document naming Liam, Ava and Nora (the production rows, verbatim).
#   2. household_stray_person_refs() finds exactly those rows, counts per name,
#      and does NOT report the legitimate ones ("Mrs. Kim's studio" in a
#      description, "Riverside"/"Biscuit" as vocabulary, "Grandma's birthday").
#   3. 097 up: every stray calendar row is superseded IN PLACE (never deleted,
#      its ical_data intact, one UPDATE undoes it), a calendar_changes 'delete'
#      row exists per retired row, the ctag bumped, the documents are renamed
#      with the reference gone, and the bill's money is untouched.
#   4. the check is EMPTY afterwards — the acceptance criterion, as a query.
#   5. THE CHECK CAN FAIL (revert-check): write the debris back and it reports
#      it again. A check that cannot fail is not a check.
#   6. re-running the repair is a no-op: no change rows, no ctag bump.
#   7. down restores every retired row (a 'create' change row each, ctag bumped
#      again) and drops the functions; up again repairs the restored debris.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG="$HERE/../migrations"
export PATH=/opt/homebrew/opt/postgresql@16/bin:$PATH
PHOST="${PGHOST:-127.0.0.1}"
PPORT="${PGPORT:-55496}"
PSQL="${PSQL:-psql} -h $PHOST -p $PPORT"
DB=homeos097

fail() { echo "FAIL: $*"; exit 1; }
q()  { $PSQL -U postgres -d "$DB" -tAF'|' -c "$1"; }
qq() { $PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -c "$1"; }
same() { # same "<label>" "<sql>" "<expected>"
  local got; got=$(q "$2")
  [ "$got" = "$3" ] || fail "$1: got '$got', want '$3'"
  echo "    OK        $1 = $3"
}

echo "=== 0. postgres, and 097 is the head with no duplicate numbers ==="
$PSQL -U postgres -d postgres -tAc "SELECT current_setting('server_version_num')::int >= 160000" | grep -qx t || fail "need PostgreSQL 16+"
echo "    $($PSQL -U postgres -d postgres -tAc "SELECT current_setting('server_version')")"
ls "$MIG"/097_*.up.sql >/dev/null 2>&1 || fail "097_household_name_debris.up.sql missing"
dups=$(ls "$MIG"/*.up.sql | sed -E 's|.*/([0-9]+)_.*|\1|' | sort | uniq -d)
[ -z "$dups" ] || fail "duplicate migration numbers: $dups"
head_num=$(ls "$MIG"/*.up.sql | sed -E 's|.*/([0-9]+)_.*|\1|' | sort -n | tail -1)
[ "$head_num" = "097" ] || fail "head is $head_num, expected 097"
echo "    no duplicates; head = 097"

echo "=== 1. fresh database, apply 001..096 ==="
$PSQL -U postgres -d postgres -c "DROP DATABASE IF EXISTS $DB;" >/dev/null
$PSQL -U postgres -d postgres -c "CREATE DATABASE $DB;" >/dev/null
$PSQL -U postgres -d "$DB" -q -c "CREATE ROLE app;" >/dev/null 2>&1
n=0
for f in $(ls "$MIG"/*.up.sql | sort); do
  bn=$(basename "$f" | cut -d_ -f1)
  [ "$bn" -ge 97 ] && continue
  out=$($PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -f - < "$f" 2>&1)
  if [ $? -ne 0 ]; then echo "--- $bn FAILED ---"; echo "$out" | tail -20; fail "baseline migration $bn"; fi
  n=$((n+1))
done
echo "    $n migrations applied (001..096)"

echo "=== 1b. the household, and the debris, exactly as production has it ==="
H='0c5890b2-dfe5-44d3-8dea-287288e7de94'
qq "INSERT INTO households (id,name,timezone) VALUES ('$H','Sims Family (war game)','America/New_York');" || fail "seed household"
qq "INSERT INTO people (household_id,display_name,relationship) VALUES
     ('$H','Amber','parent'),('$H','Jacob','parent'),('$H','Lily','child'),
     ('$H','Maya','child'),('$H','Noah','child');" || fail "seed people"
# Household vocabulary: the dog, the vet, the pediatrician, the school.
qq "INSERT INTO vendors (household_id,name) VALUES
     ('$H','Riverside Pediatrics'),('$H','Riverside Animal Hospital'),('$H','Maple Family Dental');" || fail "seed vendors"
qq "INSERT INTO pets (household_id,name) VALUES ('$H','Biscuit');" || fail "seed pet"
qq "INSERT INTO properties (household_id,name) VALUES ('$H','Main Residence');" || fail "seed property"
qq "INSERT INTO calendars (id,household_id,name,type,caldav_uid) VALUES
     ('c0000000-0000-0000-0000-00000000000f','$H','Family','family','cal-family'),
     ('c0000000-0000-0000-0000-0000000000b1','$H','Bills','bills','cal-bills');" || fail "seed calendars"

# The production titles, verbatim (spacing and em-dash included), plus the
# legitimate ones a repair must NOT touch.
ev() { # ev <calendar> <uid> <title> [<description>]
  local cal=$1 uid=$2 title=$3 desc=${4:-}
  qq "INSERT INTO calendar_objects (calendar_id,uid,ical_data,etag) VALUES
       ('$cal','$uid',
        json_build_object('title',\$t\$$title\$t\$,'description',\$d\$$desc\$d\$,
                          'start','2026-12-01T09:00:00-05:00')::text,'e$uid');" \
    || fail "seed event $title"
}
# --- debris: 3 Liam colon events, 1 Liam possessive+paren, 2 Ava, 4 Nora ---
ev c0000000-0000-0000-0000-00000000000f liam-soccer-1 'Liam: soccer practice' 'Practice at the field'
ev c0000000-0000-0000-0000-00000000000f liam-soccer-2 'Liam: soccer practice' 'Practice at the field'
ev c0000000-0000-0000-0000-00000000000f liam-dentist  'Liam: dentist'          'Cleaning'
ev c0000000-0000-0000-0000-00000000000f liam-remind   'REMIND: Write check for Liam'"'"'s field trip' 'Write the $12 check'
ev c0000000-0000-0000-0000-00000000000f liam-deadline 'DEADLINE: Send $12 check + permission slip (Liam field trip)' 'Due Dec 1'
ev c0000000-0000-0000-0000-00000000000f ava-piano-1   'Ava: piano lesson'      'Ava — Mondays, 45 min'
ev c0000000-0000-0000-0000-00000000000f ava-recital   'Ava: piano recital rehearsal' 'Piano recital rehearsal for Ava at Mrs. Kim'"'"'s studio.'
ev c0000000-0000-0000-0000-00000000000f nora-presch-1 'Nora: preschool'        'Nora — Mon/Wed/Fri'
ev c0000000-0000-0000-0000-00000000000f nora-presch-2 'Nora: preschool'        'Nora — Mon/Wed/Fri'
ev c0000000-0000-0000-0000-00000000000f nora-party    'Nora: preschool holiday party' 'Bring a snack'
# --- the Bills calendar's two strays (a parenthetical and a Nudge wrapper) ---
ev c0000000-0000-0000-0000-0000000000b1 pay-nora      'Pay Riverside Pediatrics bill — $35 (Nora well visit copay)' 'Copay $35.00'
ev c0000000-0000-0000-0000-0000000000b1 nudge-nora    'Nudge: pay Riverside Pediatrics $35 bill (due 12/10)' 'Reminder to pay the $35 bill'
# --- legitimate rows the check must NEVER report ---
ev c0000000-0000-0000-0000-00000000000f parents-visit 'Amber'"'"'s parents'"'"' visit (arrive ~4pm, leave Sun)' ''
ev c0000000-0000-0000-0000-00000000000f jacob-pickup  'Jacob: picks up the kids (Amber has a late meeting)' ''
ev c0000000-0000-0000-0000-00000000000f maya-soccer   'Maya'"'"'s spring soccer registration CLOSES — fee $185' ''
ev c0000000-0000-0000-0000-00000000000f vet-biscuit   'Pay vet bill — Biscuit ($82.50, Riverside Animal Hospital)' ''
ev c0000000-0000-0000-0000-00000000000f grandma       'Grandma'"'"'s birthday' 'Call Grandma at 6pm'
ev c0000000-0000-0000-0000-00000000000f kim-piano     'Piano recital' 'Recital for Maya at Mrs. Kim'"'"'s studio'
ev c0000000-0000-0000-0000-00000000000f hvac          'Change HVAC filter' 'Every 90 days'
ev c0000000-0000-0000-0000-00000000000f thanks        'Thanksgiving prep grocery run' ''

# --- tier-2 debris: the name is established by a label elsewhere, and this
#     row only carries it in PROSE (the three real production rows) ---
ev c0000000-0000-0000-0000-00000000000f pickup-kids 'Jacob: picks up the kids (Amber has a late meeting)' 'Amber has a late meeting — Jacob handles school/preschool pickup for Ava, Liam, and Nora. (Pickup time is a guess — adjust if dismissal is different.)'
ev c0000000-0000-0000-0000-00000000000f thanks-run  'Thanksgiving prep grocery run (Jacob)' 'Jacob is taking the kids (Ava, Liam, Nora) on the Thanksgiving prep grocery run.'
ev c0000000-0000-0000-0000-00000000000f nudge-nora2 'Nudge: pay Riverside Pediatrics bill' 'Reminder to pay the $35 Riverside Pediatrics bill (Nora well visit copay) by its 12/10 due date.'

# --- common-noun titles that capitalise a word: must NEVER be debris ---
ev c0000000-0000-0000-0000-00000000000f school-out    'School'"'"'s out (no school) — Thanksgiving week' ''
ev c0000000-0000-0000-0000-00000000000f christmas     'Christmas: tree + lights' ''
ev c0000000-0000-0000-0000-00000000000f parents-eve   'Parents'"'"' evening out' ''

# --- the bill and the document ---
qq "INSERT INTO bills (household_id,name,amount,frequency,due_day) VALUES
     ('$H','Pediatrician copay',35.00,'monthly',10);" || fail "seed bill"
qq "INSERT INTO file_blobs (id,data,size) VALUES ('b1000000-0000-0000-0000-000000000001','x',1);" || fail "seed blob"
qq "INSERT INTO files (id,household_id,blob_id,name,content_type,size,entity_type,entity_id,title,category,extracted_text)
    VALUES ('d1000000-0000-0000-0000-000000000001','$H','b1000000-0000-0000-0000-000000000001',
            'Riverside Pediatrics statement 2026-11-10 (Nora, well visit copay).txt','text/plain',42,
            'household','$H',
            'Riverside Pediatrics Statement 11/10/2026 — Nora Sims (well visit copay \$35)','medical',
            'Patient: Nora Sims');" || fail "seed document"

echo "=== 2. BEFORE: the debris is real at 096 (plain SQL: the check does not exist yet) ==="
cat > /tmp/q097_before.sql <<'SQL'
WITH n(x) AS (VALUES ('Liam'),('Ava'),('Nora'))
SELECT n.x AS name,
       (SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id
         WHERE c.household_id = :'h' AND co.superseded_at IS NULL
           AND calendar_event_label(co.ical_data, co.ical_raw) ~ ('\y' || n.x || '\y')) AS calendar,
       (SELECT count(*) FROM bills b
         WHERE b.household_id = :'h' AND (b.name || ' ' || COALESCE(b.notes,'')) ~ ('\y' || n.x || '\y')) AS bills,
       (SELECT count(*) FROM files f
         WHERE f.household_id = :'h'
           AND (f.name || ' ' || COALESCE(f.title,'')) ~ ('\y' || n.x || '\y')) AS documents
  FROM n ORDER BY n.x;
SQL
echo "    live rows naming each stray name (the ticket's before numbers):"
$PSQL -U postgres -d "$DB" -tAF'|' -v h="$H" -f /tmp/q097_before.sql | sed 's/^/      /'
same "calendar events naming Liam, Ava, Nora at 094 (Liam 5, Ava 2, Nora 4)" \
  "SELECT string_agg(n.x || '=' || (SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id
      WHERE c.household_id = '$H' AND co.superseded_at IS NULL
        AND calendar_event_label(co.ical_data, co.ical_raw) ~ ('\\y' || n.x || '\\y')), ',' ORDER BY n.x)
     FROM (VALUES ('Liam'),('Ava'),('Nora')) AS n(x)" "Ava=2,Liam=5,Nora=4"
same "documents naming one of them at 094" \
  "SELECT count(*) FROM files f WHERE f.household_id='$H' AND (f.name || ' ' || COALESCE(f.title,'')) ~ '\\y(Liam|Ava|Nora)\\y'" "1"
same "bills naming one of them at 094 (none on the real household)" \
  "SELECT count(*) FROM bills b WHERE b.household_id='$H' AND (b.name || ' ' || COALESCE(b.notes,'')) ~ '\\y(Liam|Ava|Nora)\\y'" "0"
same "the legitimate rows exist and are live (they must survive the repair)" \
  "SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id=co.calendar_id
    WHERE c.household_id='$H' AND co.superseded_at IS NULL AND co.uid IN
      ('parents-visit','jacob-pickup','maya-soccer','vet-biscuit','grandma','kim-piano','hvac','thanks')" "8"
same "3 live rows carry the names only in PROSE (tier-2 candidates, plain SQL)" \
  "SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id
    WHERE c.household_id = '$H' AND co.superseded_at IS NULL
      AND calendar_event_label(co.ical_data, co.ical_raw) !~ '\\y(Liam|Ava|Nora)\\y'
      AND (co.ical_data::jsonb ->> 'description') ~ '\\y(Liam|Ava|Nora)\\y'" "3"

echo "=== 3. UP: the repair ==="
out=$($PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -f - < "$MIG/097_household_name_debris.up.sql" 2>&1)
rc=$?; echo "$out" | grep -E "NOTICE" | sed 's/^/    /'
[ $rc -eq 0 ] || { echo "$out" | tail -20; fail "097 up"; }

echo "=== 3a. CALENDAR: retired in place, never deleted ==="
same "every debris row still EXISTS (nothing was deleted)" \
  "SELECT count(*) FROM calendar_objects WHERE uid IN
     ('liam-soccer-1','liam-soccer-2','liam-dentist','liam-remind','liam-deadline',
      'ava-piano-1','ava-recital','nora-presch-1','nora-presch-2','nora-party','pay-nora','nudge-nora')" "12"
same "no LIVE calendar row is in the check's answer" \
  "SELECT count(*) FROM household_stray_person_refs('$H') WHERE surface='calendar'" "0"
same "11 debris rows are superseded, all with reason stranger_name (Grandma's birthday is not one of them)" \
  "SELECT count(*) FROM calendar_objects WHERE superseded_reason='stranger_name'" "11"
same "the relation row survives: a relative by relation is not debris" \
  "SELECT count(*) FROM calendar_objects WHERE uid='grandma' AND superseded_at IS NULL" "1"
same "common-noun titles are not names: School's out / Christmas: / Parents' evening" \
  "SELECT count(*) FROM calendar_objects WHERE uid IN ('school-out','christmas','parents-eve') AND superseded_at IS NULL" "3"
same "a name in a DESCRIPTION is not a reference: the recital row survives" \
  "SELECT count(*) FROM calendar_objects WHERE uid='kim-piano' AND superseded_at IS NULL" "1"
same "the Nudge row stays live: its TITLE names nobody (the name was in its description)" \
  "SELECT count(*) FROM calendar_objects WHERE uid='nudge-nora' AND superseded_at IS NULL" "1"
same "their text survived (a retirement is one UPDATE, not a rewrite)" \
  "SELECT count(*) FROM calendar_objects WHERE superseded_reason='stranger_name' AND ical_data LIKE '%soccer practice%'" "2"
same "no live object still names Liam, Ava or Nora" \
  "SELECT count(*) FROM calendar_objects co JOIN calendars c ON c.id=co.calendar_id
    WHERE c.household_id='$H' AND co.superseded_at IS NULL
      AND calendar_event_label(co.ical_data,co.ical_raw) ~ '\y(Liam|Ava|Nora)\y'" "0"
same "every retired row got a calendar_changes 'delete' for a CalDAV sync" \
  "SELECT count(*) FROM calendar_changes WHERE action='delete'" "11"
same "the ctag bumped on both calendars" \
  "SELECT count(*) FROM calendars WHERE ctag NOT LIKE 'cal-%'" "2"
same "the legitimate events are still live" \
  "SELECT count(*) FROM calendar_objects WHERE superseded_at IS NULL AND uid IN
     ('parents-visit','jacob-pickup','maya-soccer','vet-biscuit','grandma','kim-piano','hvac','thanks')" "8"

echo "=== 3b. DOCUMENTS: renamed, the reference gone, nothing else touched ==="
q "SELECT name || '  ||  ' || title FROM files WHERE household_id='$H'" | sed 's/^/      /'
same "the document's name lost the reference" \
  "SELECT count(*) FROM files WHERE household_id='$H' AND name ~ '\yNora\y'" "0"
same "the document's title lost the reference and the surname" \
  "SELECT count(*) FROM files WHERE household_id='$H' AND coalesce(title,'') ~ '\y(Nora|Sims)\y'" "0"
same "the renamed name keeps its extension and its subject" \
  "SELECT name FROM files WHERE household_id='$H'" "Riverside Pediatrics statement 2026-11-10 (well visit copay).txt"
same "the scanned body text is NOT rewritten (a rename is not an OCR edit)" \
  "SELECT extracted_text FROM files WHERE household_id='$H'" "Patient: Nora Sims"

echo "=== 3c. BILLS: name renamed, money and dates untouched ==="
same "the bill keeps its amount and due day" \
  "SELECT name || '|' || amount || '|' || due_day FROM bills WHERE household_id='$H'" "Pediatrician copay|35.00|10"

echo "=== 3d. TIER 2: prose debris is scrubbed, the rows survive ==="
echo "    the three descriptions after the repair:"
q "SELECT calendar_event_label(ical_data,ical_raw) || '  ||  ' || COALESCE(ical_data::jsonb->>'description','(none)')
     FROM calendar_objects WHERE uid IN ('pickup-kids','thanks-run','nudge-nora2') ORDER BY 1" | sed 's/^/      /'
same "all three rows are still LIVE (a description does not retire a real family row)" \
  "SELECT count(*) FROM calendar_objects WHERE uid IN ('pickup-kids','thanks-run','nudge-nora2') AND superseded_at IS NULL" "3"
same "none of the three descriptions names a debris child any more" \
  "SELECT count(*) FROM calendar_objects WHERE uid IN ('pickup-kids','thanks-run','nudge-nora2')
     AND (ical_data::jsonb ->> 'description') ~ '\\y(Liam|Ava|Nora)\\y'" "0"
same "a names-only list became 'the kids' and the sentence still reads" \
  "SELECT ical_data::jsonb ->> 'description' FROM calendar_objects WHERE uid='thanks-run'" \
  "Jacob is taking the kids on the Thanksgiving prep grocery run."
same "the names-only parenthetical went whole; the rest of the sentence survives" \
  "SELECT ical_data::jsonb ->> 'description' FROM calendar_objects WHERE uid='pickup-kids'" \
  "Amber has a late meeting — Jacob handles school/preschool pickup for the kids. (Pickup time is a guess — adjust if dismissal is different.)"
same "a parenthetical with a real subject keeps it" \
  "SELECT ical_data::jsonb ->> 'description' FROM calendar_objects WHERE uid='nudge-nora2'" \
  "Reminder to pay the \$35 Riverside Pediatrics bill (well visit copay) by its 12/10 due date."
same "tier 2 finds nothing once the prose is scrubbed" \
  "SELECT count(*) FROM household_stray_person_refs('$H') WHERE where_='text'" "0"
same "…but the established names are still known (the retired rows are the record)" \
  "SELECT count(*) FROM unnest(household_stray_names('$H')) AS n(x) WHERE n.x IN ('Ava','Liam','Nora')" "3"
qq "INSERT INTO calendar_objects (calendar_id,uid,ical_data,etag)
    VALUES ('c0000000-0000-0000-0000-00000000000f','prose-again',
            json_build_object('title','Grocery run','description','Taking Nora to the store')::text,'e8');" || fail "inject prose debris"
same "a live row that starts naming an established child in prose is caught" \
  "SELECT count(*) FROM household_stray_person_refs('$H') WHERE where_='text'" "1"
same "…and named as tier-2 prose" \
  "SELECT surface || ':' || ref || ':' || where_ FROM household_stray_person_refs('$H') WHERE where_='text'" "calendar:Nora:text"
qq "DELETE FROM calendar_objects WHERE uid='prose-again';" || fail "clear prose debris"
same "and after clearing it, the check is empty again" \
  "SELECT count(*) FROM household_stray_person_refs('$H')" "0"

echo "=== 4. ACCEPTANCE: THE CHECK IS EMPTY ==="
same "household_stray_person_refs() finds nothing" \
  "SELECT count(*) FROM household_stray_person_refs('$H')" "0"
same "and the repair itself reports stray_remaining = 0" \
  "SELECT stray_remaining FROM repair_household_name_debris('$H')" "0"

echo "=== 5. THE CHECK CAN FAIL (revert-check): write the debris back ==="
qq "INSERT INTO calendar_objects (calendar_id,uid,ical_data,etag) VALUES
     ('c0000000-0000-0000-0000-00000000000f','debris-again',
      json_build_object('title','Liam: soccer practice')::text,'e9');" || fail "re-inject debris"
same "the check reports the re-injected row (this is what makes it a check)" \
  "SELECT count(*) FROM household_stray_person_refs('$H')" "1"
same "…naming the right row and the right name" \
  "SELECT surface || ':' || ref FROM household_stray_person_refs('$H')" "calendar:Liam"
qq "DELETE FROM calendar_objects WHERE uid='debris-again';" || fail "clear re-injected debris"
same "and it is empty again" "SELECT count(*) FROM household_stray_person_refs('$H')" "0"

echo "=== 6. RE-RUN: the repair is a no-op on a repaired household ==="
changes_before=$(q "SELECT count(*) FROM calendar_changes")
ctags_before=$(q "SELECT md5(string_agg(ctag,'|' ORDER BY id)) FROM calendars")
q "SELECT 'cal=' || calendar_superseded || ' doc=' || documents_renamed || ' bill=' || bills_renamed FROM repair_household_name_debris('$H')" | sed 's/^/      /'
same "no new calendar_changes rows" "SELECT count(*) FROM calendar_changes" "$changes_before"
same "no ctag bump" "SELECT md5(string_agg(ctag,'|' ORDER BY id)) FROM calendars" "$ctags_before"

echo "=== 7. DOWN: every retired row is live again, with a 'create' change row ==="
out=$($PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -f - < "$MIG/097_household_name_debris.down.sql" 2>&1)
rc=$?; [ $rc -eq 0 ] || { echo "$out" | tail -20; fail "097 down"; }
echo "$out" | grep NOTICE | sed 's/^/    /'
same "no row carries stranger_name any more (the restored CHECK forbids it)" \
  "SELECT count(*) FROM calendar_objects WHERE superseded_reason='stranger_name'" "0"
same "all 11 retired rows are live again" \
  "SELECT count(*) FROM calendar_objects WHERE superseded_at IS NULL AND uid IN
     ('liam-soccer-1','liam-soccer-2','liam-dentist','liam-remind','liam-deadline',
      'ava-piano-1','ava-recital','nora-presch-1','nora-presch-2','nora-party','pay-nora')" "11"
same "each un-retirement wrote a calendar_changes 'create'" \
  "SELECT count(*) FROM calendar_changes WHERE action='create'" "11"
same "the down migration left no 097 function behind" \
  "SELECT count(*) FROM pg_proc WHERE proname IN ('strip_person_ref','person_ref_stop_words','household_known_names','household_people_names','scrub_names_from_text','household_stray_names','person_text_mentions')" "0"
out=$($PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -f - < "$MIG/097_household_name_debris.down.sql" 2>&1)
[ $? -eq 0 ] || fail "097 down twice"
echo "    down twice OK"
same "the check and the repair are gone at 094" \
  "SELECT count(*) FROM pg_proc WHERE proname IN ('household_stray_person_refs','repair_household_name_debris')" "0"
same "documents stay renamed on a downgrade (deliberate: debris is not restored)" \
  "SELECT count(*) FROM files WHERE household_id='$H' AND name ~ '\yNora\y'" "0"

echo "=== 7b. UP AGAIN: the restored debris is repaired again ==="
out=$($PSQL -U postgres -d "$DB" -v ON_ERROR_STOP=1 -q -f - < "$MIG/097_household_name_debris.up.sql" 2>&1)
rc=$?; echo "$out" | grep NOTICE | sed 's/^/    /'
[ $rc -eq 0 ] || { echo "$out" | tail -20; fail "097 up again"; }
same "up again: the check is empty again" \
  "SELECT count(*) FROM household_stray_person_refs('$H')" "0"

echo "=== 8. the rule, pinned case by case ==="
same "person_name_refs('Liam: soccer practice')" "SELECT array_to_string(person_name_refs('Liam: soccer practice'),',')" "Liam"
same "person_name_refs('REMIND: Write check for Liam''s field trip')" \
  "SELECT array_to_string(person_name_refs('REMIND: Write check for Liam''s field trip'),',')" "Liam"
same "person_name_refs('DEADLINE: Send \$12 check (Liam field trip)')" \
  "SELECT array_to_string(person_name_refs('DEADLINE: Send \$12 check (Liam field trip)'),',')" "Liam"
same "person_name_refs('Pay ... - 35 (Nora well visit copay)')" \
  "SELECT array_to_string(person_name_refs('Pay Riverside Pediatrics bill - \$35 (Nora well visit copay)'),',')" "Nora"
same "person_name_refs('Statement 11/10/2026 - Nora Sims (well visit)')" \
  "SELECT array_to_string(person_name_refs('Riverside Pediatrics Statement 11/10/2026 — Nora Sims (well visit copay \$35)'),',')" "Nora"
same "person_name_refs('Jacob: picks up the kids')" "SELECT array_to_string(person_name_refs('Jacob: picks up the kids'),',')" "Jacob"
same "person_name_refs('Nudge: pay ...') - a wrapping word is not a name" \
  "SELECT array_to_string(person_name_refs('Nudge: pay Riverside Pediatrics \$35 bill (due 12/10)'),',')" ""
same "person_name_refs('School''s out (no school)') - a common noun is not a name" \
  "SELECT coalesce(array_to_string(person_name_refs('School''s out (no school)'),','),'')" ""
same "person_name_refs('School district property tax due') - no reference" \
  "SELECT coalesce(array_to_string(person_name_refs('School district property tax due'),','),'')" ""
same "person_name_refs('Grandma''s birthday') - a relation is not a name" \
  "SELECT coalesce(array_to_string(person_name_refs('Grandma''s birthday'),','),'')" ""
same "person_name_refs('Change HVAC filter') - no reference at all" \
  "SELECT coalesce(array_to_string(person_name_refs('Change HVAC filter'),','),'')" ""

echo "=== 9. strip_person_ref never empties a label ==="
same "a name-only label keeps its old name rather than becoming empty" \
  "SELECT coalesce(strip_person_ref('Liam','Liam'),'<kept>')" "Liam"
same "the repair's COALESCE keeps the old name for a name-only document" \
  "SELECT COALESCE(NULLIF(strip_person_ref('Liam.pdf','Liam'),''),'Liam.pdf')" "Liam.pdf"
same "the parenthetical wrapper stays, the reference goes" \
  "SELECT strip_person_ref('Riverside Pediatrics statement 2026-11-10 (Nora, well visit copay).txt','Nora')" \
  "Riverside Pediatrics statement 2026-11-10 (well visit copay).txt"
same "the em-dash segment goes whole, surname included" \
  "SELECT strip_person_ref('Riverside Pediatrics Statement 11/10/2026 — Nora Sims (well visit copay \$35)','Nora')" \
  "Riverside Pediatrics Statement 11/10/2026 (well visit copay \$35)"
same "the possessive goes, the rest stays" \
  "SELECT strip_person_ref('Write check for Liam''s field trip','Liam')" "Write check for field trip"
same "the leading colon shape goes, the rest stays" \
  "SELECT strip_person_ref('Nora: preschool','Nora')" "preschool"

echo
echo "ALL 097 CHECKS PASSED"
