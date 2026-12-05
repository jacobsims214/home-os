package calendar

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"home-os/icalx"
)

// Calendar represents a calendar collection.
type Calendar struct {
	ID          string    `json:"id"`
	HouseholdID string    `json:"household_id"`
	PropertyID  *string   `json:"property_id,omitempty"`
	Name        string    `json:"name"`
	Type        string    `json:"type"`
	Color       string    `json:"color"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// Event is a calendar event stored as structured JSON inside ical_data.
type Event struct {
	ID          string    `json:"id"`
	CalendarID  string    `json:"calendar_id"`
	EventType   string    `json:"event_type"`
	Title       string    `json:"title"`
	Description string    `json:"description"`
	Start       time.Time `json:"start"`
	End         time.Time `json:"end"`
	AllDay      bool      `json:"all_day"`
	Location    string    `json:"location"`
	Color       string    `json:"color"`
	EntityType  string    `json:"entity_type,omitempty"`
	EntityID    string    `json:"entity_id,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`

	// Recurrence (#4458), stored in ical_raw / rrule, not in the JSON.
	// RRule is an RFC 5545 RRULE value ("FREQ=WEEKLY;BYDAY=TU,TH").
	// TimeZone is the IANA zone a timed series repeats in (wall-clock time
	// kept across DST); empty means UTC. ExDates are excluded instances
	// (their original starts).
	RRule     string      `json:"rrule,omitempty"`
	ExDates   []time.Time `json:"exdates,omitempty"`
	TimeZone  string      `json:"timezone,omitempty"`
	Reminders []Reminder  `json:"reminders,omitempty"`

	// Read-only. Recurring is true for a series (or one of its
	// occurrences); RecurrenceID identifies an occurrence returned by a
	// range listing (its original start). Occurrences share the series ID.
	Recurring    bool       `json:"recurring,omitempty"`
	RecurrenceID *time.Time `json:"recurrence_id,omitempty"`

	// Read-only, filled by the listing reads (localday.go, #4550): the
	// event's day, weekday and wall clock in the household's zone, so no
	// client has to turn an instant into a date or a time. Not stored in
	// ical_data, so a write can never leave them stale.
	LocalDate    string `json:"local_date,omitempty"`
	Weekday      string `json:"weekday,omitempty"`
	LocalTime    string `json:"local_time,omitempty"`
	EndLocalDate string `json:"end_local_date,omitempty"`
	EndLocalTime string `json:"end_local_time,omitempty"`

	// remindersSet: Reminders were given by the client (replace the
	// event's alarms) rather than omitted (keep them).
	remindersSet bool
}

// Repo handles calendar database operations.
type Repo struct {
	pool *pgxpool.Pool
}

func NewRepo(pool *pgxpool.Pool) *Repo {
	return &Repo{pool: pool}
}

// GetCalendarByIDForHousehold returns the calendar with the given ID if it
// exists, belongs to the given household AND the caller's role may see its
// kind (access.go). Returns (nil, nil) when the calendar does not exist, is
// owned by a different household, or is hidden from the role — callers MUST
// treat all of them as 404 Not Found so that an attacker cannot distinguish
// "no such calendar" from "calendar exists but isn't yours or isn't for you"
// (matching the CalDAV-side pattern in apps/calendar/internal/db/repo.go).
func (r *Repo) GetCalendarByIDForHousehold(ctx context.Context, calendarID, householdID uuid.UUID, role string) (*Calendar, error) {
	var c Calendar
	err := r.pool.QueryRow(ctx,
		`SELECT c.id, c.household_id, c.property_id, c.name, c.type, COALESCE(c.color,'#6366f1'), c.created_at, c.updated_at
		 FROM calendars c WHERE c.id = $1 AND c.household_id = $2
		   AND `+calendarVisibleSQL("$3"),
		calendarID, householdID, role,
	).Scan(&c.ID, &c.HouseholdID, &c.PropertyID, &c.Name, &c.Type, &c.Color, &c.CreatedAt, &c.UpdatedAt)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get calendar for household: %w", err)
	}
	return &c, nil
}

// GetEventCalendarID returns the calendar_id of the event with the given ID.
// Returns uuid.Nil if the event does not exist. Used by the DeleteEvent
// handler to resolve an event's owning calendar before verifying household
// ownership — the event ID alone is not enough to scope the check.
func (r *Repo) GetEventCalendarID(ctx context.Context, eventID uuid.UUID) (uuid.UUID, error) {
	var calendarID uuid.UUID
	err := r.pool.QueryRow(ctx,
		`SELECT calendar_id FROM calendar_objects WHERE id = $1`,
		eventID,
	).Scan(&calendarID)
	if err == pgx.ErrNoRows {
		return uuid.Nil, nil
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("get event calendar id: %w", err)
	}
	return calendarID, nil
}

// ListCalendars returns the calendars of a household that the caller's role
// may see (access.go): a housesitter gets the Family, Properties and custom
// calendars and not the Bills, Maintenance or Vehicles ones.
func (r *Repo) ListCalendars(ctx context.Context, householdID uuid.UUID, role string) ([]Calendar, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT c.id, c.household_id, c.property_id, c.name, c.type, COALESCE(c.color,'#6366f1'), c.created_at, c.updated_at
		 FROM calendars c WHERE c.household_id = $1
		   AND `+calendarVisibleSQL("$2")+`
		 ORDER BY c.name`,
		householdID, role)
	if err != nil {
		return nil, fmt.Errorf("list calendars: %w", err)
	}
	defer rows.Close()

	var cals []Calendar
	for rows.Next() {
		var c Calendar
		if err := rows.Scan(&c.ID, &c.HouseholdID, &c.PropertyID, &c.Name, &c.Type, &c.Color, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, fmt.Errorf("list calendars: scan: %w", err)
		}
		cals = append(cals, c)
	}
	if cals == nil {
		cals = []Calendar{}
	}
	return cals, nil
}

// CreateCalendar inserts a new calendar. propertyID can be nil for
// household-wide calendars. The type must be one of ValidCalendarType's: the
// caller checks it so a bad type is a 400 naming the allowed kinds, not a
// 23514 from the enum.
func (r *Repo) CreateCalendar(ctx context.Context, householdID uuid.UUID, name, calType, color string, propertyID *uuid.UUID) (*Calendar, error) {
	uid := uuid.New().String()
	var c Calendar
	err := r.pool.QueryRow(ctx,
		`INSERT INTO calendars (household_id, property_id, name, type, color, caldav_uid)
		 VALUES ($1, $2, $3, $4, $5, $6)
		 RETURNING id, household_id, property_id, name, type, COALESCE(color,'#6366f1'), created_at, updated_at`,
		householdID, propertyID, name, calType, color, uid,
	).Scan(&c.ID, &c.HouseholdID, &c.PropertyID, &c.Name, &c.Type, &c.Color, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return nil, fmt.Errorf("create calendar: %w", err)
	}
	return &c, nil
}

// calendarTypes is the calendars.type enum (packages/db/migrations/012) minus
// the ones only a sync worker creates. The two SYSTEM kinds, bills and
// maintenance, mirror Money's bills and Upkeep's maintenance tasks: their
// events are written by that feature's repo, so neither is offered here. See
// IsSystemCalendarType.
var calendarTypes = map[string]bool{
	"family":     true,
	"vehicles":   true,
	"properties": true,
	"custom":     true,
}

// ValidCalendarType reports whether a create may use typ. bills and
// maintenance are refused: a second Bills calendar would sit beside the one
// every bill mirror is written to, empty and confusing.
func ValidCalendarType(typ string) bool { return calendarTypes[typ] }

// IsSystemCalendarType reports whether typ is a calendar kind the household
// does not create, rename or delete: bills and maintenance exist only as the
// mirror of Money and Upkeep. Renaming one would move the name under the
// feature that owns it and break CalDAV clients pointed at it; deleting one
// would either lose the sync target (maintenance lookup below) or have the
// next bill sync make it again.
func IsSystemCalendarType(typ string) bool {
	return typ == "bills" || typ == "maintenance"
}

// SystemCalendarReason is the sentence the API returns and the UI shows when a
// rename or delete of a system calendar is refused, so the refusal explains
// itself and names where the person CAN change what they were looking at.
func SystemCalendarReason(typ string) string {
	switch typ {
	case "bills":
		return "The Bills calendar belongs to Money: its entries are your bills. Change a bill in Money, or make a custom calendar for other dates."
	case "maintenance":
		return "The Maintenance calendar belongs to Upkeep: its entries are your maintenance tasks. Change a task in Upkeep, or make a custom calendar for other dates."
	default:
		return "This calendar is kept by another part of Home OS, so it can't be renamed or deleted here."
	}
}

// ErrCalendarNotFound is returned when the calendar is missing, belongs to
// another household, or the caller's role may not see it. The handler answers
// 404 for all three, as GetCalendarByIDForHousehold does, so an attacker
// cannot tell "no such calendar" from "not yours" or "not for you".
var ErrCalendarNotFound = errors.New("calendar not found")

// ErrSystemCalendar is returned for a write that would change a system
// calendar's identity (bills/maintenance). See SystemCalendarReason.
var ErrSystemCalendar = errors.New("system calendar")

// RenameCalendar sets a calendar's name. A system calendar is refused with
// ErrSystemCalendar and a calendar the role cannot see is ErrCalendarNotFound:
// the same visibility rule ListCalendars applies, so a housesitter cannot
// rename what they cannot list.
func (r *Repo) RenameCalendar(ctx context.Context, householdID, calendarID uuid.UUID, role, name string) (*Calendar, error) {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("rename calendar: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var typ string
	err = tx.QueryRow(ctx,
		`SELECT c.type::text FROM calendars c
		 WHERE c.id = $1 AND c.household_id = $2 AND `+calendarVisibleSQL("$3")+`
		 FOR UPDATE`,
		calendarID, householdID, role).Scan(&typ)
	if err == pgx.ErrNoRows {
		return nil, ErrCalendarNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("rename calendar: read: %w", err)
	}
	if IsSystemCalendarType(typ) {
		return nil, ErrSystemCalendar
	}

	// The ctag bump is what tells a phone calendaring against this calendar
	// (CalDAV) that its display name changed; without it the phone keeps
	// showing the old name until something else moves the collection.
	var c Calendar
	err = tx.QueryRow(ctx,
		`UPDATE calendars SET name = $2, ctag = gen_random_uuid()::text, updated_at = NOW()
		 WHERE id = $1 AND household_id = $3
		 RETURNING id, household_id, property_id, name, type, COALESCE(color,'#6366f1'), created_at, updated_at`,
		calendarID, name, householdID,
	).Scan(&c.ID, &c.HouseholdID, &c.PropertyID, &c.Name, &c.Type, &c.Color, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		return nil, fmt.Errorf("rename calendar: update: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("rename calendar: commit: %w", err)
	}
	return &c, nil
}

// DeleteCalendar removes a calendar and, by ON DELETE CASCADE on
// calendar_objects (migration 013), its stored events. A system calendar is
// refused with ErrSystemCalendar: bills and maintenance mirror another part of
// Home OS, so deleting one loses their sync target or is undone by the next
// sync, and the honest way to stop SEEING one is the calendar filter on the
// calendar page, not a delete.
func (r *Repo) DeleteCalendar(ctx context.Context, householdID, calendarID uuid.UUID, role string) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("delete calendar: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var typ string
	err = tx.QueryRow(ctx,
		`SELECT c.type::text FROM calendars c
		 WHERE c.id = $1 AND c.household_id = $2 AND `+calendarVisibleSQL("$3")+`
		 FOR UPDATE`,
		calendarID, householdID, role).Scan(&typ)
	if err == pgx.ErrNoRows {
		return ErrCalendarNotFound
	}
	if err != nil {
		return fmt.Errorf("delete calendar: read: %w", err)
	}
	if IsSystemCalendarType(typ) {
		return ErrSystemCalendar
	}

	if _, err := tx.Exec(ctx, `DELETE FROM calendars WHERE id = $1 AND household_id = $2`, calendarID, householdID); err != nil {
		return fmt.Errorf("delete calendar: delete: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("delete calendar: commit: %w", err)
	}
	return nil
}

// EventRange is an optional listing window. When both bounds are set,
// recurring events are expanded into their occurrences in [Start, End).
type EventRange struct {
	Start, End *time.Time
}

func (rg EventRange) expands() bool { return rg.Start != nil && rg.End != nil }

const eventColumns = `co.id, co.calendar_id, co.uid, co.ical_data, co.event_type, co.entity_type, co.entity_id, co.created_at, co.updated_at, co.ical_raw`

// liveOnly keeps retired entries out of the listing reads (#4943): migration
// 073 supersedes a calendar entry in place when a bill with the same name and
// amount is the record for it, so the entry is not deleted (its text, notes and
// people survive) but no listing shows it. Without this a phone's Bills
// calendar, or GET /api/v1/calendars/events, still showed "Electric bill due —
// $180" beside the bill's own projection, which is what made a briefing call a
// paid bill unpaid.
const liveOnly = ` AND co.superseded_at IS NULL`

// rangeFilter appends the calendar_objects.starts_at / ends_at (035)
// prefilter for a listing window. The bounds are widened by 48h because
// all-day events are stored at midnight UTC and placed in the household's
// zone in Go; recurring series are kept whenever they start before the
// window ends, since their stored end is only the first occurrence's. A
// series recurs either through the rrule column or through an RDATE list,
// which lives in ical_raw and nowhere else (an RDATE-only series has rrule
// NULL), so the raw is tested too. Property names are case-insensitive in
// RFC 5545 and clients write the property however they like, hence ILIKE.
// Exact filtering happens in Go.
func rangeFilter(query string, args []any, rg EventRange) (string, []any) {
	if rg.End != nil {
		args = append(args, rg.End.Add(allDayPrefilterSlop))
		query += fmt.Sprintf(" AND co.starts_at <= $%d", len(args))
	}
	if rg.Start != nil {
		args = append(args, rg.Start.Add(-allDayPrefilterSlop))
		query += fmt.Sprintf(" AND (co.ends_at >= $%d OR co.rrule IS NOT NULL OR co.ical_raw ILIKE '%%RDATE%%')", len(args))
	}
	return query, args
}

// HouseholdLocation returns the household's configured zone (households.
// timezone), used to place all-day and floating occurrences. UTC when unset
// or invalid.
func (r *Repo) HouseholdLocation(ctx context.Context, householdID uuid.UUID) *time.Location {
	var tz string
	if err := r.pool.QueryRow(ctx, `SELECT timezone FROM households WHERE id = $1`, householdID).Scan(&tz); err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			log.Printf("calendar: household timezone: %v", err)
		}
		return time.UTC
	}
	if tz == "" || tz == "UTC" {
		return time.UTC
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		log.Printf("calendar: household %s has invalid timezone %q: %v", householdID, tz, err)
		return time.UTC
	}
	return loc
}

// collectEvents scans event rows, expanding recurring series over the range
// when it has both bounds and applying the single-event range filter
// otherwise. With a full range the result is sorted by start.
func collectEvents(rows pgx.Rows, rg EventRange, loc *time.Location, what string) ([]Event, error) {
	defer rows.Close()
	events := []Event{}
	for rows.Next() {
		var id, calID, uid, icalData, eventType string
		var entityType, entityID, icalRaw *string
		var createdAt, updatedAt time.Time
		if err := rows.Scan(&id, &calID, &uid, &icalData, &eventType, &entityType, &entityID, &createdAt, &updatedAt, &icalRaw); err != nil {
			return nil, fmt.Errorf("%s: scan: %w", what, err)
		}
		ev, err := parseEventJSON(id, calID, icalData, eventType, entityType, entityID, createdAt, updatedAt)
		if err != nil {
			log.Printf("calendar: %s: skip malformed event id=%s: %v", what, id, err)
			continue
		}
		obj := currentObject(ev, icalRaw)
		attachRecurrence(ev, obj)
		if ev.Recurring && rg.expands() {
			events = append(events, expandEvent(*ev, obj, *rg.Start, *rg.End, loc)...)
			continue
		}
		if !ev.Recurring && !inRange(ev, rg.Start, rg.End) {
			continue
		}
		if ev.Recurring && rg.End != nil && ev.Start.After(*rg.End) {
			continue
		}
		events = append(events, *ev)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("%s: %w", what, err)
	}
	if rg.expands() {
		sortByStart(events)
	}
	// Every listing answers each event's day, weekday and wall clock in the
	// household's zone (#4550), occurrences included, so the UI never derives
	// them.
	setLocalDays(events, loc)
	setLocalTimesAll(events, loc)
	return events, nil
}

// ListEvents returns the events of a calendar. With a full range, recurring
// events come back as their occurrences in the range (RECURRENCE-ID
// overrides and EXDATEs applied), sorted by start; otherwise series are
// returned once, as stored.
func (r *Repo) ListEvents(ctx context.Context, calendarID uuid.UUID, rg EventRange, loc *time.Location, role string) ([]Event, error) {
	// The calendars join is what makes the event's calendar kind checkable
	// (access.go): an event is visible only when the role may see both its
	// calendar's kind and its own.
	query, args := rangeFilter(`SELECT `+eventColumns+`
		FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id
		WHERE co.calendar_id = $1`+liveOnly, []any{calendarID}, rg)
	query = visibleToRole(query, fmt.Sprintf("$%d", len(args)+1))
	args = append(args, role)
	rows, err := r.pool.Query(ctx, query+` ORDER BY co.created_at`, args...)
	if err != nil {
		return nil, fmt.Errorf("list events: %w", err)
	}
	return collectEvents(rows, rg, loc, "list events")
}

// ListAllEvents returns events across all calendars for a household, with
// the same range and expansion rules as ListEvents. If propertyID is
// provided, only calendars scoped to that property are read.
func (r *Repo) ListAllEvents(ctx context.Context, householdID uuid.UUID, rg EventRange, propertyID *uuid.UUID, loc *time.Location, role string) ([]Event, error) {
	query := `SELECT ` + eventColumns + ` FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id WHERE c.household_id = $1` + liveOnly
	args := []any{householdID}
	if propertyID != nil {
		args = append(args, *propertyID)
		query += fmt.Sprintf(" AND c.property_id = $%d", len(args))
	}
	// A housesitter listing every event of the household still gets no bill
	// mirror (kind 'bill') and nothing from the Bills, Maintenance or
	// Vehicles calendars (access.go).
	query = visibleToRole(query, fmt.Sprintf("$%d", len(args)+1))
	args = append(args, role)
	query, args = rangeFilter(query, args, rg)
	rows, err := r.pool.Query(ctx, query+` ORDER BY co.created_at`, args...)
	if err != nil {
		return nil, fmt.Errorf("list all events: %w", err)
	}
	return collectEvents(rows, rg, loc, "list all events")
}

// prepareEvent validates and normalises a create/update and defaults the
// zone of a timed series to the household's, so a weekly 09:00 stays at
// 09:00 across DST.
func prepareEvent(ev *Event, loc *time.Location) error {
	rr, err := normalizeRRule(ev.RRule)
	if err != nil {
		return err
	}
	ev.RRule = rr
	if err := normalizeTimes(ev); err != nil {
		return err
	}
	if err := validateReminders(ev.Reminders); err != nil {
		return err
	}
	if len(ev.ExDates) > maxExDates {
		return invalidf("at most %d exdates", maxExDates)
	}
	if ev.AllDay {
		ev.TimeZone = ""
	} else if ev.TimeZone == "" && ev.RRule != "" && loc != nil && loc != time.UTC {
		ev.TimeZone = loc.String()
	}
	if ev.TimeZone != "" {
		if _, err := resolveZone(ev.TimeZone); err != nil {
			return err
		}
	}
	ev.Recurring = ev.RRule != ""
	ev.RecurrenceID = nil
	return nil
}

// CreateEvent inserts a new event into a calendar, records a calendar_changes
// row (action=create) for sync-collection, and bumps the parent calendar's
// CTag — all in a single transaction. If any statement fails the whole
// operation rolls back, so Apple Calendar sync is never left pointing at a
// stale CTag while the event row has already been written, and sync-collection
// is never left blind to a created event.
//
// The JSON (ical_data), the full iCalendar (ical_raw, built by icalx with
// the RRULE, EXDATEs and reminder VALARMs) and the rrule column are written
// together from the same values, so CalDAV serves the raw text. An invalid
// or unsupported rule is an errInvalidEvent (HTTP 400).
func (r *Repo) CreateEvent(ctx context.Context, calendarID uuid.UUID, ev *Event, loc *time.Location) (*Event, error) {
	if err := prepareEvent(ev, loc); err != nil {
		return nil, err
	}
	ev.ID = uuid.New().String()
	ev.CalendarID = calendarID.String()
	ev.CreatedAt = time.Now()
	ev.UpdatedAt = ev.CreatedAt

	icalData, err := marshalEventJSON(ev)
	if err != nil {
		return nil, fmt.Errorf("create event: marshal: %w", err)
	}
	icalRaw, rrule, err := applyToObject(&icalx.Object{UID: ev.ID}, ev, 0)
	if err != nil {
		return nil, err
	}
	etag := uuid.New().String()

	var entityType, entityID *string
	if ev.EntityType != "" {
		entityType = &ev.EntityType
	}
	if ev.EntityID != "" {
		entityID = &ev.EntityID
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, fmt.Errorf("create event: begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	_, err = tx.Exec(ctx,
		`INSERT INTO calendar_objects (id, calendar_id, uid, ical_data, etag, event_type, entity_type, entity_id, ical_raw, rrule)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		ev.ID, calendarID, ev.ID, icalData, etag, ev.EventType, entityType, entityID, icalRaw, rrule,
	)
	if err != nil {
		return nil, fmt.Errorf("create event: insert: %w", err)
	}

	// Record the change row inside the same tx so sync-collection clients see
	// the new event on their next incremental sync. The revision is assigned
	// by the calendar_changes_revision_seq DEFAULT.
	if _, err = tx.Exec(ctx,
		`INSERT INTO calendar_changes (calendar_id, event_uid, action) VALUES ($1, $2, 'create')`,
		calendarID, ev.ID,
	); err != nil {
		return nil, fmt.Errorf("create event: record change: %w", err)
	}

	if _, err = tx.Exec(ctx,
		`UPDATE calendars SET ctag = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1`,
		calendarID,
	); err != nil {
		return nil, fmt.Errorf("create event: bump ctag: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("create event: commit: %w", err)
	}
	return ev, nil
}

// EventPatch is a partial update; nil fields keep their stored value.
// RRule "" removes the recurrence; Reminders [] removes all reminders.
type EventPatch struct {
	Title       *string      `json:"title"`
	Description *string      `json:"description"`
	Location    *string      `json:"location"`
	Color       *string      `json:"color"`
	EventType   *string      `json:"event_type"`
	Start       *time.Time   `json:"start"`
	End         *time.Time   `json:"end"`
	AllDay      *bool        `json:"all_day"`
	RRule       *string      `json:"rrule"`
	ExDates     *[]time.Time `json:"exdates"`
	TimeZone    *string      `json:"timezone"`
	Reminders   *[]Reminder  `json:"reminders"`
}

// UpdateEvent applies a patch to an event of calendarID, in one transaction
// with a calendar_changes row (action=update) and a CTag bump. It returns
// (nil, nil) when the event does not exist in that calendar.
//
// The event is read the way CalDAV serves it: from ical_raw when that is
// still current (so a phone's ATTENDEEs, overrides, VTIMEZONEs and alarms
// survive an API edit), from the JSON otherwise. The patched values are then
// written to ical_data, ical_raw and rrule together; keys of the JSON this
// package does not model are kept and CalDAV's `sequence` is bumped.
func (r *Repo) UpdateEvent(ctx context.Context, calendarID, eventID uuid.UUID, p EventPatch, loc *time.Location) (*Event, error) {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, fmt.Errorf("update event: begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var id, calID, uid, icalData, eventType string
	var entityType, entityID, icalRaw *string
	var createdAt, updatedAt time.Time
	err = tx.QueryRow(ctx,
		`SELECT `+eventColumns+` FROM calendar_objects co WHERE co.id = $1 AND co.calendar_id = $2 FOR UPDATE`,
		eventID, calendarID,
	).Scan(&id, &calID, &uid, &icalData, &eventType, &entityType, &entityID, &createdAt, &updatedAt, &icalRaw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("update event: load: %w", err)
	}
	ev, err := parseEventJSON(id, calID, icalData, eventType, entityType, entityID, createdAt, updatedAt)
	if err != nil {
		return nil, fmt.Errorf("update event: stored event: %w", err)
	}
	obj := currentObject(ev, icalRaw)
	attachRecurrence(ev, obj)
	if obj == nil {
		obj = &icalx.Object{UID: uid}
	}

	wasAllDay := ev.AllDay
	setStr := func(dst *string, v *string) {
		if v != nil {
			*dst = *v
		}
	}
	setStr(&ev.Title, p.Title)
	setStr(&ev.Description, p.Description)
	setStr(&ev.Location, p.Location)
	setStr(&ev.Color, p.Color)
	setStr(&ev.EventType, p.EventType)
	setStr(&ev.RRule, p.RRule)
	setStr(&ev.TimeZone, p.TimeZone)
	if p.AllDay != nil {
		ev.AllDay = *p.AllDay
	}
	switch {
	case p.Start != nil && p.End == nil:
		// Moving the start keeps the duration.
		d := ev.End.Sub(ev.Start)
		ev.Start = *p.Start
		ev.End = ev.Start.Add(d)
		if ev.AllDay {
			ev.End = civilUTC(ev.Start).Add(d)
		}
	case p.Start != nil:
		ev.Start, ev.End = *p.Start, *p.End
	case p.End != nil:
		ev.End = *p.End
	}
	if wasAllDay != ev.AllDay && p.End == nil {
		ev.End = time.Time{} // re-derive: one day, or one hour
	}
	if p.ExDates != nil {
		ev.ExDates = *p.ExDates
	}
	if p.Reminders != nil {
		ev.Reminders = *p.Reminders
		ev.remindersSet = true
	}
	if ev.Title == "" {
		return nil, invalidf("title required")
	}
	if err := prepareEvent(ev, loc); err != nil {
		return nil, err
	}

	merged := map[string]any{}
	if jerr := json.Unmarshal([]byte(icalData), &merged); jerr != nil {
		merged = map[string]any{}
	}
	sequence := 1
	if seq, ok := merged["sequence"].(float64); ok {
		sequence = int(seq) + 1
	}
	b, err := marshalEventJSON(ev)
	if err != nil {
		return nil, fmt.Errorf("update event: marshal: %w", err)
	}
	fields := map[string]any{}
	if err := json.Unmarshal([]byte(b), &fields); err != nil {
		return nil, fmt.Errorf("update event: marshal: %w", err)
	}
	for k, v := range fields {
		merged[k] = v
	}
	merged["sequence"] = sequence
	newData, err := json.Marshal(merged)
	if err != nil {
		return nil, fmt.Errorf("update event: marshal: %w", err)
	}

	newRaw, rrule, err := applyToObject(obj, ev, sequence)
	if err != nil {
		return nil, err
	}

	if err := tx.QueryRow(ctx,
		`UPDATE calendar_objects
		    SET ical_data = $1, ical_raw = $2, rrule = $3, event_type = $4, etag = $5, updated_at = NOW()
		  WHERE id = $6
		  RETURNING updated_at`,
		string(newData), newRaw, rrule, ev.EventType, uuid.NewString(), eventID,
	).Scan(&ev.UpdatedAt); err != nil {
		return nil, fmt.Errorf("update event: update: %w", err)
	}
	if err := recordMaintenanceChange(ctx, tx, calID, uid, "update"); err != nil {
		return nil, fmt.Errorf("update event: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("update event: commit: %w", err)
	}
	return ev, nil
}

// DeleteEvent removes an event, records a calendar_changes row
// (action=delete) for sync-collection, and bumps the parent calendar's CTag
// in a single transaction. The CTag bump is required so CalDAV clients see
// the deletion; without it the event would remain visible in Apple Calendar
// until the next full re-sync. The change row is required so sync-collection
// emits a 404 tombstone that tells incremental-sync clients to remove the
// event locally.
//
// The change row is only recorded when a row was actually deleted — a
// repeated DELETE for an already-removed event affects zero rows and must not
// produce a spurious tombstone (idempotent delete contract preserved).
func (r *Repo) DeleteEvent(ctx context.Context, eventID uuid.UUID) error {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("delete event: begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var calendarID uuid.UUID
	var eventUID string
	err = tx.QueryRow(ctx,
		`DELETE FROM calendar_objects WHERE id = $1 RETURNING calendar_id, uid`,
		eventID,
	).Scan(&calendarID, &eventUID)
	if err != nil {
		if err == pgx.ErrNoRows {
			// Nothing to delete — preserve the prior contract of returning nil
			// for a missing event (no change row or CTag bump needed). The
			// deferred Rollback is a no-op since we never wrote anything.
			return nil
		}
		return fmt.Errorf("delete event: delete: %w", err)
	}

	// Record the delete change row so sync-collection can emit a 404
	// tombstone for this event_uid on the next incremental sync.
	if _, err = tx.Exec(ctx,
		`INSERT INTO calendar_changes (calendar_id, event_uid, action) VALUES ($1, $2, 'delete')`,
		calendarID, eventUID,
	); err != nil {
		return fmt.Errorf("delete event: record change: %w", err)
	}

	if _, err = tx.Exec(ctx,
		`UPDATE calendars SET ctag = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1`,
		calendarID,
	); err != nil {
		return fmt.Errorf("delete event: bump ctag: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("delete event: commit: %w", err)
	}
	return nil
}

// ─────────────────────────────────────────────
// Maintenance sync. A maintenance task with a due date is an ALL-DAY event on
// the family's Maintenance calendar (fallback: the family's first calendar;
// no calendar: no event), calendar_objects entity_type 'maintenance_task',
// entity_id = task id. Every create/update/delete records a calendar_changes
// row and bumps the calendar ctag so phones sync.
//
// This mirrors apps/mcp/internal/maintenance/task.go (syncEvent,
// recordChange, maintenance_delete) exactly; the two modules cannot share a
// package, so a change to one must be made to the other. Both have mirrored
// integration tests (maintenance_sync_test.go here, tools_test.go there).
//
// Deleting a maintenance event deletes its task through the 027 trigger
// (AFTER DELETE since 038); deleting a task deletes its event through the
// 038 rehome trigger.
// ─────────────────────────────────────────────

// maintenanceCivil returns t's calendar date as midnight UTC, the way pgx
// scans a DATE column.
func maintenanceCivil(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// UpsertMaintenanceEvent creates or updates the calendar event of a
// maintenance task with a due date, in one transaction. An existing event
// stays on its calendar and keeps keys this package doesn't model (the CalDAV
// service's `sequence`, which is bumped). A new event goes on the Maintenance
// calendar, or the first calendar; a family with no calendar gets no event
// and no error.
func (r *Repo) UpsertMaintenanceEvent(ctx context.Context, householdID, taskID uuid.UUID, title, description string, dueDate time.Time) error {
	start := maintenanceCivil(dueDate)
	fields := map[string]any{
		"title":       title,
		"description": description,
		"start":       start.Format(time.RFC3339),
		"end":         start.AddDate(0, 0, 1).Format(time.RFC3339),
		"all_day":     true,
		"event_type":  "maintenance",
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("upsert maintenance event: begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var eventID, calendarID, uid, icalData string
	err = tx.QueryRow(ctx,
		`SELECT co.id::text, co.calendar_id::text, co.uid, co.ical_data
		   FROM calendar_objects co JOIN calendars c ON c.id = co.calendar_id
		  WHERE c.household_id = $1 AND co.entity_id = $2
		    AND co.entity_type = 'maintenance_task'
		  ORDER BY co.created_at LIMIT 1
		  FOR UPDATE OF co`, householdID, taskID,
	).Scan(&eventID, &calendarID, &uid, &icalData)
	switch {
	case err == nil:
		merged := map[string]any{}
		if jerr := json.Unmarshal([]byte(icalData), &merged); jerr != nil {
			merged = map[string]any{}
		}
		if seq, ok := merged["sequence"].(float64); ok {
			merged["sequence"] = seq + 1
		}
		for k, v := range fields {
			merged[k] = v
		}
		b, _ := json.Marshal(merged)
		// ical_raw / rrule are cleared with the JSON change so CalDAV
		// regenerates the event from the JSON instead of serving a stale
		// raw copy (#4406, #4458). A maintenance event has no recurrence.
		if _, err := tx.Exec(ctx,
			`UPDATE calendar_objects SET ical_data = $1, etag = $2, event_type = 'maintenance',
			        entity_type = 'maintenance_task', ical_raw = NULL, rrule = NULL, updated_at = NOW()
			  WHERE id = $3`, string(b), uuid.NewString(), eventID); err != nil {
			return fmt.Errorf("upsert maintenance event: update: %w", err)
		}
		if err := recordMaintenanceChange(ctx, tx, calendarID, uid, "update"); err != nil {
			return fmt.Errorf("upsert maintenance event: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("upsert maintenance event: commit: %w", err)
		}
		return nil
	case errors.Is(err, pgx.ErrNoRows):
	default:
		return fmt.Errorf("upsert maintenance event: find event: %w", err)
	}

	err = tx.QueryRow(ctx,
		`SELECT id::text FROM calendars WHERE household_id = $1
		  ORDER BY (type = 'maintenance') DESC, created_at, id LIMIT 1`, householdID,
	).Scan(&calendarID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("upsert maintenance event: find calendar: %w", err)
	}
	eventID = uuid.NewString()
	b, _ := json.Marshal(fields)
	if _, err := tx.Exec(ctx,
		`INSERT INTO calendar_objects (id, calendar_id, uid, ical_data, etag, event_type, entity_type, entity_id)
		 VALUES ($1, $2, $3, $4, $5, 'maintenance', 'maintenance_task', $6)`,
		eventID, calendarID, eventID, string(b), uuid.NewString(), taskID); err != nil {
		return fmt.Errorf("upsert maintenance event: insert: %w", err)
	}
	if err := recordMaintenanceChange(ctx, tx, calendarID, eventID, "create"); err != nil {
		return fmt.Errorf("upsert maintenance event: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("upsert maintenance event: commit: %w", err)
	}
	return nil
}

// DeleteMaintenanceEvent deletes a maintenance task's calendar events (scoped
// to the household) and records a delete change for each, in one
// transaction. The 027 trigger deletes the task with its event, so callers
// use this to delete the task itself; a task with no event is left alone and
// the caller deletes it directly. A repeat call deletes nothing and records
// nothing.
func (r *Repo) DeleteMaintenanceEvent(ctx context.Context, householdID, taskID uuid.UUID) error {
	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("delete maintenance event: begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx,
		`DELETE FROM calendar_objects co USING calendars c
		  WHERE c.id = co.calendar_id AND c.household_id = $1
		    AND co.entity_id = $2 AND co.entity_type = 'maintenance_task'
		  RETURNING co.calendar_id::text, co.uid`, householdID, taskID)
	if err != nil {
		return fmt.Errorf("delete maintenance event: %w", err)
	}
	type deleted struct{ calendarID, uid string }
	var events []deleted
	for rows.Next() {
		var e deleted
		if err := rows.Scan(&e.calendarID, &e.uid); err != nil {
			rows.Close()
			return fmt.Errorf("delete maintenance event: scan: %w", err)
		}
		events = append(events, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("delete maintenance event: %w", err)
	}
	for _, e := range events {
		if err := recordMaintenanceChange(ctx, tx, e.calendarID, e.uid, "delete"); err != nil {
			return fmt.Errorf("delete maintenance event: %w", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("delete maintenance event: commit: %w", err)
	}
	return nil
}

// recordMaintenanceChange adds a calendar_changes row and bumps the
// calendar's ctag (MCP: recordChange).
func recordMaintenanceChange(ctx context.Context, tx pgx.Tx, calendarID, uid, action string) error {
	if _, err := tx.Exec(ctx,
		`INSERT INTO calendar_changes (calendar_id, event_uid, action) VALUES ($1, $2, $3)`,
		calendarID, uid, action); err != nil {
		return fmt.Errorf("record calendar change: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`UPDATE calendars SET ctag = gen_random_uuid()::text, updated_at = NOW() WHERE id = $1`,
		calendarID); err != nil {
		return fmt.Errorf("bump calendar ctag: %w", err)
	}
	return nil
}
