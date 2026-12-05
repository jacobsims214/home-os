package calendar

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"home-os/api/internal/middleware"
	"home-os/api/pkg/apierr"
)

type Handler struct {
	repo *Repo
}

func NewHandler(repo *Repo) *Handler {
	return &Handler{repo: repo}
}

// ListCalendars GET /api/v1/calendars
func (h *Handler) ListCalendars(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	// The role decides which calendars are visible (access.go): a housesitter
	// does not get the Bills calendar at all.
	cals, err := h.repo.ListCalendars(r.Context(), hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	apierr.JSON(w, http.StatusOK, map[string]any{"data": cals})
}

// CreateCalendar POST /api/v1/calendars
func (h *Handler) CreateCalendar(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, _ := uuid.Parse(claims.HouseholdID)

	var req struct {
		Name       string `json:"name"`
		Type       string `json:"type"`
		Color      string `json:"color"`
		PropertyID string `json:"property_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid body")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		apierr.BadRequest(w, "Give the calendar a name.")
		return
	}
	if req.Type == "" {
		req.Type = "custom"
	}
	// bills and maintenance are the mirror of Money and Upkeep: a person may
	// not make a second one (ValidCalendarType). A clear 400 here beats the
	// 500 a bad enum value would otherwise become.
	if !ValidCalendarType(req.Type) {
		apierr.BadRequest(w, "A calendar's kind is one of family, vehicles, properties or custom.")
		return
	}
	if req.Color == "" {
		req.Color = "#6366f1"
	}
	var propertyID *uuid.UUID
	if req.PropertyID != "" {
		pid, err := uuid.Parse(req.PropertyID)
		if err != nil {
			apierr.BadRequest(w, "invalid property_id")
			return
		}
		propertyID = &pid
	}
	cal, err := h.repo.CreateCalendar(r.Context(), hid, name, req.Type, req.Color, propertyID)
	if err != nil {
		// calendars.property_id is a same-family FK (migration 058): another
		// family's or a missing property is a 23503, answered as 404.
		apierr.DB(w, err)
		return
	}
	apierr.JSON(w, http.StatusCreated, map[string]any{"data": cal})
}

// writeCalendarWriteError answers a rename/delete refusal: ErrSystemCalendar
// is 409 with the reason a system calendar cannot be changed (the UI shows the
// message as it is), ErrCalendarNotFound is 404, anything else is apierr.DB.
// The refusal is a conflict rather than a 403 because the caller HAS the right
// to write the household's calendars — this one calendar is kept elsewhere.
func writeCalendarWriteError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrSystemCalendar):
		apierr.Conflict(w, "This calendar is kept by another part of Home OS, so it can't be renamed or deleted here.")
	case errors.Is(err, ErrCalendarNotFound):
		apierr.NotFound(w, "Calendar not found.")
	default:
		apierr.DB(w, err)
	}
}

// RenameCalendar PATCH /api/v1/calendars/{id}
//
// The body is {"name": "..."}. The system calendars (bills, maintenance) are
// refused with a 409 and a sentence saying where the person can change what
// they were looking at (SystemCalendarReason), instead of a silent success
// that the next sync would undo.
func (h *Handler) RenameCalendar(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.NotFound(w, "Calendar not found.")
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid body")
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		apierr.BadRequest(w, "Give the calendar a name.")
		return
	}
	if len([]rune(name)) > 255 {
		apierr.BadRequest(w, "That name is too long: keep it under 255 characters.")
		return
	}

	// Read the kind first so a refused system calendar answers with ITS
	// reason; the repo's refusal stays the guard, this is the sentence.
	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), id, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "Calendar not found.")
		return
	}
	if IsSystemCalendarType(cal.Type) {
		apierr.Conflict(w, SystemCalendarReason(cal.Type))
		return
	}

	updated, err := h.repo.RenameCalendar(r.Context(), hid, id, claims.Role, name)
	if err != nil {
		writeCalendarWriteError(w, err)
		return
	}
	apierr.JSON(w, http.StatusOK, map[string]any{"data": updated})
}

// DeleteCalendar DELETE /api/v1/calendars/{id}
//
// The system calendars (bills, maintenance) are refused with a 409 and the
// same kind of sentence as a rename: their entries are another feature's
// records, and "stop showing me this one" is the calendar filter. A custom,
// family, vehicles or properties calendar is removed with its events.
func (h *Handler) DeleteCalendar(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.NotFound(w, "Calendar not found.")
		return
	}

	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), id, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "Calendar not found.")
		return
	}
	if IsSystemCalendarType(cal.Type) {
		apierr.Conflict(w, SystemCalendarReason(cal.Type))
		return
	}

	if err := h.repo.DeleteCalendar(r.Context(), hid, id, claims.Role); err != nil {
		writeCalendarWriteError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// parseRange reads the optional start/end (RFC 3339) query parameters. With
// both, recurring events are expanded into occurrences in [start, end), so
// the window is bounded. It returns a client error message, or "".
func parseRange(r *http.Request) (EventRange, string) {
	var rg EventRange
	for _, p := range []struct {
		name string
		dst  **time.Time
	}{{"start", &rg.Start}, {"end", &rg.End}} {
		v := r.URL.Query().Get(p.name)
		if v == "" {
			continue
		}
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			return rg, "invalid " + p.name + ": use RFC 3339, e.g. 2026-11-15T00:00:00Z"
		}
		*p.dst = &t
	}
	if rg.expands() {
		if !rg.End.After(*rg.Start) {
			return rg, "end must be after start"
		}
		if rg.End.Sub(*rg.Start) > maxExpandRange {
			return rg, "range too long: at most 3 years"
		}
	}
	return rg, ""
}

// eventListResponse is a listing's body: the events (each carrying its
// local_date, weekday and local_time, see localday.go) and, for a requested
// range, the weekday of every day in it, so a calendar grid draws its column
// headers from data instead of deriving a weekday from a date (#4550).
//
// `days` is omitted for an unbounded listing, which has no range to describe.
func eventListResponse(events []Event, rg EventRange) map[string]any {
	body := map[string]any{"data": events}
	if rg.expands() {
		body["days"] = rangeDays(*rg.Start, *rg.End, 0)
	}
	return body
}

// writeEventError answers a create/update error: 400 with the message for
// invalid input (bad or unsupported RRULE, timezone, reminders), then
// apierr.DB: an entity_type that is not a registered entity kind is 400
// (calendar_objects.entity_type is entity_kind since migration 070), an
// entity of another family or a missing one is 404. 500 otherwise.
func writeEventError(w http.ResponseWriter, err error) {
	if msg, ok := IsInvalidEvent(err); ok {
		apierr.BadRequest(w, msg)
		return
	}
	apierr.DB(w, err)
}

// ListEvents GET /api/v1/calendars/:id/events[?start=&end=]
//
// With both start and end, recurring events are returned as their
// occurrences in [start, end) (overrides and EXDATEs applied), each with the
// series id and a recurrence_id, sorted by start.
func (h *Handler) ListEvents(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	calID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid calendar id")
		return
	}
	// Verify the target calendar belongs to the caller's household and is
	// one the caller's role may see before reading events. 404 (not 403) on
	// either, so neither cross-tenant nor hidden-calendar existence leaks: a
	// housesitter asking for the Bills calendar gets the same answer as for a
	// calendar that does not exist.
	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), calID, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "calendar not found")
		return
	}
	rg, msg := parseRange(r)
	if msg != "" {
		apierr.BadRequest(w, msg)
		return
	}
	events, err := h.repo.ListEvents(r.Context(), calID, rg, h.repo.HouseholdLocation(r.Context(), hid), claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	apierr.JSON(w, http.StatusOK, eventListResponse(events, rg))
}

// ListAllEvents GET /api/v1/calendars/events — all events for household
func (h *Handler) ListAllEvents(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, _ := uuid.Parse(claims.HouseholdID)

	rg, msg := parseRange(r)
	if msg != "" {
		apierr.BadRequest(w, msg)
		return
	}
	var propertyID *uuid.UUID
	if pidStr := r.URL.Query().Get("property_id"); pidStr != "" {
		pid, err := uuid.Parse(pidStr)
		if err == nil {
			propertyID = &pid
		}
	}
	events, err := h.repo.ListAllEvents(r.Context(), hid, rg, propertyID, h.repo.HouseholdLocation(r.Context(), hid), claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	apierr.JSON(w, http.StatusOK, eventListResponse(events, rg))
}

// CreateEvent POST /api/v1/calendars/:id/events
func (h *Handler) CreateEvent(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	calID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid calendar id")
		return
	}
	// Verify the target calendar belongs to the caller's household before
	// writing into it. 404 (not 403) on mismatch so cross-tenant calendar
	// existence is not leaked. Writes are family-only (ResCalendar write =
	// rolesFamily), and every family role may see every calendar kind, so the
	// role filter never hides a calendar from a writer here.
	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), calID, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "calendar not found")
		return
	}
	var ev Event
	if err := json.NewDecoder(r.Body).Decode(&ev); err != nil {
		apierr.BadRequest(w, "invalid body")
		return
	}
	if ev.Title == "" {
		apierr.BadRequest(w, "title required")
		return
	}
	if ev.EventType == "" {
		ev.EventType = "custom"
	}
	// The linked record: both or neither, and the id a UUID. The kind is
	// checked by the entity_kind domain and the family by the owner trigger
	// (migration 070); writeEventError maps those to 400 and 404.
	if (ev.EntityType == "") != (ev.EntityID == "") {
		apierr.BadRequest(w, "entity_type and entity_id must be given together")
		return
	}
	if ev.EntityID != "" {
		if _, err := uuid.Parse(ev.EntityID); err != nil {
			apierr.BadRequest(w, "invalid entity_id")
			return
		}
	}
	ev.remindersSet = true
	created, err := h.repo.CreateEvent(r.Context(), calID, &ev, h.repo.HouseholdLocation(r.Context(), hid))
	if err != nil {
		writeEventError(w, err)
		return
	}
	apierr.JSON(w, http.StatusCreated, map[string]any{"data": created})
}

// UpdateEvent PATCH /api/v1/calendars/:id/events/:eventId
//
// Partial update: omitted fields keep their value. "rrule": "" ends the
// recurrence, "reminders": [] removes the reminders. ical_data, ical_raw and
// rrule are rewritten together.
func (h *Handler) UpdateEvent(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	calID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid calendar id")
		return
	}
	eventID, err := uuid.Parse(chi.URLParam(r, "eventId"))
	if err != nil {
		apierr.BadRequest(w, "invalid event id")
		return
	}
	// 404 for a calendar of another household, and for an event that is
	// not in this calendar, so neither existence leaks.
	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), calID, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "event not found")
		return
	}
	var p EventPatch
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		apierr.BadRequest(w, "invalid body")
		return
	}
	updated, err := h.repo.UpdateEvent(r.Context(), calID, eventID, p, h.repo.HouseholdLocation(r.Context(), hid))
	if err != nil {
		writeEventError(w, err)
		return
	}
	if updated == nil {
		apierr.NotFound(w, "event not found")
		return
	}
	apierr.JSON(w, http.StatusOK, map[string]any{"data": updated})
}

// DeleteEvent DELETE /api/v1/calendars/:id/events/:eventId
func (h *Handler) DeleteEvent(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "missing auth")
		return
	}
	hid, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	eventID, err := uuid.Parse(chi.URLParam(r, "eventId"))
	if err != nil {
		apierr.BadRequest(w, "invalid event id")
		return
	}
	// Resolve the event's owning calendar, then verify that calendar belongs
	// to the caller's household before deleting. The event ID alone is not
	// enough to scope the check — an attacker could pass any event ID.
	// 404 (not 403) on mismatch so cross-tenant event/calendar existence is
	// not leaked. A genuinely missing event is also 404 here for consistency
	// with the not-owned path (both look identical to the caller).
	calID, err := h.repo.GetEventCalendarID(r.Context(), eventID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if calID == uuid.Nil {
		apierr.NotFound(w, "event not found")
		return
	}
	cal, err := h.repo.GetCalendarByIDForHousehold(r.Context(), calID, hid, claims.Role)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if cal == nil {
		apierr.NotFound(w, "event not found")
		return
	}
	if err := h.repo.DeleteEvent(r.Context(), eventID); err != nil {
		apierr.InternalError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
