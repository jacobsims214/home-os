package maintenance

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"home-os/api/internal/auth"
	"home-os/api/internal/calendar"
	"home-os/api/internal/middleware"
	"home-os/api/internal/search"
	"home-os/api/internal/subject"
	"home-os/api/pkg/apierr"
)

type searchIndexer interface {
	IndexDocument(ctx context.Context, doc search.SearchDocument) error
	DeleteDocument(ctx context.Context, id string) error
}

// calendarSyncer is the subset of calendar.Repo needed for maintenance sync.
type calendarSyncer interface {
	UpsertMaintenanceEvent(ctx context.Context, householdID, taskID uuid.UUID, title, description string, dueDate time.Time) error
	DeleteMaintenanceEvent(ctx context.Context, householdID, taskID uuid.UUID) error
}

// Handler holds the dependencies needed by maintenance HTTP handlers.
type Handler struct {
	repo    *Repo
	calSync calendarSyncer
	search  searchIndexer
}

// NewHandler creates a new maintenance handler.
func NewHandler(repo *Repo) *Handler {
	return &Handler{repo: repo}
}

func (h *Handler) WithCalendarRepo(cr *calendar.Repo) *Handler {
	h.calSync = cr
	return h
}

func (h *Handler) WithSearchClient(sc *search.Client) *Handler {
	h.search = sc
	return h
}

func (h *Handler) indexTask(ctx context.Context, t *Task) {
	if h.search == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("maintenance: panic during search indexing", "panic", r)
		}
	}()
	body := ""
	if t.Description != nil {
		body = *t.Description
	}
	if t.Status != "" {
		body += " " + string(t.Status)
	}
	if t.Cost != nil {
		body += " " + *t.Cost
	}
	doc := search.SearchDocument{
		ID: "maintenance-task-" + t.ID.String(), HouseholdID: t.HouseholdID.String(),
		EntityType: "maintenance_task", EntityID: t.ID.String(),
		Title: t.Name, Body: body,
		CreatedAt: t.CreatedAt.Unix(), UpdatedAt: t.UpdatedAt.Unix(),
	}
	if t.PropertyID != nil {
		pid := t.PropertyID.String()
		doc.PropertyID = &pid
	}
	if t.AssetID != nil {
		aid := t.AssetID.String()
		doc.Tags = append(doc.Tags, "asset:"+aid)
	}
	if t.VehicleID != nil {
		vid := t.VehicleID.String()
		doc.Tags = append(doc.Tags, "vehicle:"+vid)
	}
	if err := h.search.IndexDocument(context.Background(), doc); err != nil {
		slog.Warn("maintenance: failed to index task", "id", t.ID, "error", err)
	}
}

func (h *Handler) deleteTaskIndex(ctx context.Context, id string) {
	if h.search == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("maintenance: panic during search deletion", "panic", r)
		}
	}()
	if err := h.search.DeleteDocument(context.Background(), "maintenance-task-"+id); err != nil {
		slog.Warn("maintenance: failed to delete task from search", "id", id, "error", err)
	}
}

func (h *Handler) indexSchedule(ctx context.Context, s *Schedule) {
	if h.search == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("maintenance: panic during search indexing", "panic", r)
		}
	}()
	body := ""
	if s.Description != nil {
		body = *s.Description
	}
	if s.EstimatedCost != nil {
		body += " " + *s.EstimatedCost
	}
	if s.RRule != "" {
		body += " " + s.RRule
	}
	doc := search.SearchDocument{
		ID: "maintenance-schedule-" + s.ID.String(), HouseholdID: s.HouseholdID.String(),
		EntityType: "maintenance_schedule", EntityID: s.ID.String(),
		Title: s.Name, Body: body,
		CreatedAt: s.CreatedAt.Unix(), UpdatedAt: s.UpdatedAt.Unix(),
	}
	if s.PropertyID != nil {
		pid := s.PropertyID.String()
		doc.PropertyID = &pid
	}
	if s.AssetID != nil {
		aid := s.AssetID.String()
		doc.Tags = append(doc.Tags, "asset:"+aid)
	}
	if s.VehicleID != nil {
		vid := s.VehicleID.String()
		doc.Tags = append(doc.Tags, "vehicle:"+vid)
	}
	if err := h.search.IndexDocument(context.Background(), doc); err != nil {
		slog.Warn("maintenance: failed to index schedule", "id", s.ID, "error", err)
	}
}

func (h *Handler) deleteScheduleIndex(ctx context.Context, id string) {
	if h.search == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Warn("maintenance: panic during search deletion", "panic", r)
		}
	}()
	if err := h.search.DeleteDocument(context.Background(), "maintenance-schedule-"+id); err != nil {
		slog.Warn("maintenance: failed to delete schedule from search", "id", id, "error", err)
	}
}

// --- task request / response types ---

type createTaskRequest struct {
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	DueDate     *string `json:"due_date,omitempty"` // RFC3339 date
	ScheduleID  *string `json:"schedule_id,omitempty"`
	subject.Fields
	Cost     *string `json:"cost,omitempty"`
	VendorID *string `json:"vendor_id,omitempty"`
	Notes    *string `json:"notes,omitempty"`
}

type updateTaskRequest struct {
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Status      *string `json:"status,omitempty"`
	DueDate     *string `json:"due_date,omitempty"`
	CompletedAt *string `json:"completed_at,omitempty"`
	ScheduleID  *string `json:"schedule_id,omitempty"`
	subject.Fields
	Cost     *string `json:"cost,omitempty"`
	VendorID *string `json:"vendor_id,omitempty"`
	Notes    *string `json:"notes,omitempty"`
}

// statusOnly reports whether the request changes nothing but status,
// completed_at and notes (what a vendor may change).
func (req updateTaskRequest) statusOnly() bool {
	f := req.Fields
	return req.Name == nil && req.Description == nil && req.DueDate == nil && req.ScheduleID == nil &&
		req.Cost == nil && req.VendorID == nil &&
		f.PropertyID == nil && f.VehicleID == nil && f.AssetID == nil && f.EntityType == nil && f.EntityID == nil
}

type taskResponse struct {
	ID          string  `json:"id"`
	HouseholdID string  `json:"household_id"`
	ScheduleID  *string `json:"schedule_id,omitempty"`
	PropertyID  *string `json:"property_id,omitempty"`
	AssetID     *string `json:"asset_id,omitempty"`
	VehicleID   *string `json:"vehicle_id,omitempty"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Status      string  `json:"status"`
	DueDate     *string `json:"due_date,omitempty"`
	CompletedAt *string `json:"completed_at,omitempty"`
	Cost        *string `json:"cost,omitempty"`
	VendorID    *string `json:"vendor_id,omitempty"`
	Notes       *string `json:"notes,omitempty"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

// --- schedule request / response types ---

type createScheduleRequest struct {
	Name          string  `json:"name"`
	Description   *string `json:"description,omitempty"`
	RRule         string  `json:"rrule"`
	EstimatedCost *string `json:"estimated_cost,omitempty"`
	subject.Fields
	VendorID *string `json:"vendor_id,omitempty"`
}

type scheduleResponse struct {
	ID            string  `json:"id"`
	HouseholdID   string  `json:"household_id"`
	PropertyID    *string `json:"property_id,omitempty"`
	AssetID       *string `json:"asset_id,omitempty"`
	VehicleID     *string `json:"vehicle_id,omitempty"`
	Name          string  `json:"name"`
	Description   *string `json:"description,omitempty"`
	RRule         string  `json:"rrule"`
	EstimatedCost *string `json:"estimated_cost,omitempty"`
	VendorID      *string `json:"vendor_id,omitempty"`
	// NextDue is the earliest due date among this schedule's open tasks
	// (YYYY-MM-DD), derived at read time: maintenance_schedules stores no
	// next-due column. Absent when nothing is open.
	NextDue   *string `json:"next_due,omitempty"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
}

// updateScheduleRequest is a PATCH body: every field is optional, and only the
// ones present are written. rrule is the cadence ("FREQ=MONTHLY;INTERVAL=6"),
// subject.Fields move the schedule to another property, asset or vehicle, and
// due_date writes the next-due date a person sets on the schedule's open task.
type updateScheduleRequest struct {
	Name          *string `json:"name,omitempty"`
	Description   *string `json:"description,omitempty"`
	RRule         *string `json:"rrule,omitempty"`
	EstimatedCost *string `json:"estimated_cost,omitempty"`
	// DueDate sets next_due on the schedule's earliest open task (creating
	// that task when the schedule has none open yet). A schedule's date
	// lives on a task, so this is how "next due" is edited.
	DueDate *string `json:"due_date,omitempty"`
	// ClearSubject says "about nothing in particular, the family's". It
	// exists because subject.Fields is made of pointers with omitempty: an
	// absent field and an explicit null decode the same, so without this a
	// schedule could be moved between a furnace and the van but never back to
	// "the house's, not a thing".
	ClearSubject bool `json:"clear_subject,omitempty"`
	subject.Fields
}

// --- helpers ---

func parseUUID(s *string) (*uuid.UUID, error) {
	if s == nil || *s == "" {
		return nil, nil
	}
	id, err := uuid.Parse(*s)
	if err != nil {
		return nil, err
	}
	return &id, nil
}

func uuidStr(id uuid.UUID) string {
	return id.String()
}

func parseDate(s *string) (*time.Time, error) {
	if s == nil || *s == "" {
		return nil, nil
	}
	// Accept both full RFC3339 timestamps and date-only strings.
	t, err := time.Parse(time.RFC3339, *s)
	if err == nil {
		return &t, nil
	}
	t, err = time.Parse("2006-01-02", *s)
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func timePtr(t time.Time) string {
	return t.Format(time.RFC3339)
}

func toTaskResponse(t *Task) taskResponse {
	resp := taskResponse{
		ID:          t.ID.String(),
		HouseholdID: t.HouseholdID.String(),
		Name:        t.Name,
		Description: t.Description,
		Status:      string(t.Status),
		Cost:        t.Cost,
		Notes:       t.Notes,
		CreatedAt:   timePtr(t.CreatedAt),
		UpdatedAt:   timePtr(t.UpdatedAt),
	}
	if t.ScheduleID != nil {
		s := t.ScheduleID.String()
		resp.ScheduleID = &s
	}
	if t.PropertyID != nil {
		s := t.PropertyID.String()
		resp.PropertyID = &s
	}
	if t.AssetID != nil {
		s := t.AssetID.String()
		resp.AssetID = &s
	}
	if t.VehicleID != nil {
		s := t.VehicleID.String()
		resp.VehicleID = &s
	}
	if t.DueDate != nil {
		s := timePtr(*t.DueDate)
		resp.DueDate = &s
	}
	if t.CompletedAt != nil {
		s := timePtr(*t.CompletedAt)
		resp.CompletedAt = &s
	}
	if t.VendorID != nil {
		s := t.VendorID.String()
		resp.VendorID = &s
	}
	return resp
}

func toScheduleResponse(s *Schedule) scheduleResponse {
	resp := scheduleResponse{
		ID:            s.ID.String(),
		HouseholdID:   s.HouseholdID.String(),
		Name:          s.Name,
		Description:   s.Description,
		RRule:         s.RRule,
		EstimatedCost: s.EstimatedCost,
		CreatedAt:     timePtr(s.CreatedAt),
		UpdatedAt:     timePtr(s.UpdatedAt),
	}
	if s.PropertyID != nil {
		v := s.PropertyID.String()
		resp.PropertyID = &v
	}
	if s.AssetID != nil {
		v := s.AssetID.String()
		resp.AssetID = &v
	}
	resp.VehicleID = subject.String(s.VehicleID)
	if s.VendorID != nil {
		v := s.VendorID.String()
		resp.VendorID = &v
	}
	return resp
}

// withNextDue sets next_due from the per-schedule map the list and patch
// handlers read once per request (see Repo.NextDueBySchedule).
func withNextDue(resp scheduleResponse, next map[uuid.UUID]time.Time) scheduleResponse {
	if id, err := uuid.Parse(resp.ID); err == nil {
		if due, ok := next[id]; ok {
			v := due.Format("2006-01-02")
			resp.NextDue = &v
		}
	}
	return resp
}

// vendorScope returns the caller's vendor scope (#4799): for a member with
// role vendor whose membership is linked to a vendors row, that vendor's id,
// and the handlers then show and update only that vendor's tasks and
// schedules (others are absent: omitted from lists, 404 on update). nil for
// every other caller, including an unlinked vendor, who keeps seeing every
// job. The link is read from memberships on each request, so setting or
// clearing it applies at once. A vendor without a membership row (or
// without a users.id in the claims) is refused, failing closed.
func (h *Handler) vendorScope(w http.ResponseWriter, r *http.Request, claims *auth.Claims, householdID uuid.UUID) (*uuid.UUID, bool) {
	if claims.Role != auth.RoleVendor {
		return nil, true
	}
	userID, err := uuid.Parse(claims.UserID)
	if err != nil {
		apierr.Forbidden(w, "the vendor role needs a signed-in user")
		return nil, false
	}
	vendorID, err := h.repo.LinkedVendor(r.Context(), householdID, userID)
	if errors.Is(err, ErrNotMember) {
		apierr.Forbidden(w, "not a member of this household")
		return nil, false
	}
	if err != nil {
		apierr.InternalError(w, err)
		return nil, false
	}
	return vendorID, true
}

// ownJob reports whether a record assigned to vendorID is visible in scope
// (nil scope: everything).
func ownJob(scope, vendorID *uuid.UUID) bool {
	return scope == nil || (vendorID != nil && *vendorID == *scope)
}

// ListTasks returns all maintenance tasks for the authenticated household.
// Supports optional query params: status and property_id.
// GET /api/v1/maintenance/tasks.
func (h *Handler) ListTasks(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	var status *TaskStatus
	if s := r.URL.Query().Get("status"); s != "" {
		ts := TaskStatus(s)
		if !ValidTaskStatus(ts) {
			apierr.BadRequest(w, "invalid status filter")
			return
		}
		status = &ts
	}

	var propertyID *uuid.UUID
	if pid := r.URL.Query().Get("property_id"); pid != "" {
		id, err := uuid.Parse(pid)
		if err != nil {
			apierr.BadRequest(w, "invalid property_id")
			return
		}
		propertyID = &id
	}

	scope, ok := h.vendorScope(w, r, claims, householdID)
	if !ok {
		return
	}

	tasks, err := h.repo.ListTasks(r.Context(), householdID, status, propertyID, scope)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	resp := make([]taskResponse, 0, len(tasks))
	for _, t := range tasks {
		resp = append(resp, toTaskResponse(t))
	}

	apierr.JSON(w, http.StatusOK, map[string]any{"data": resp})
}

// CreateTask creates a new maintenance task for the authenticated household.
// POST /api/v1/maintenance/tasks.
func (h *Handler) CreateTask(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	var req createTaskRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	if req.Name == "" {
		apierr.BadRequest(w, "name is required")
		return
	}

	dueDate, err := parseDate(req.DueDate)
	if err != nil {
		apierr.BadRequest(w, "invalid due_date format; use RFC3339 or YYYY-MM-DD")
		return
	}

	scheduleID, err := parseUUID(req.ScheduleID)
	if err != nil {
		apierr.BadRequest(w, "invalid schedule_id")
		return
	}
	var subj subject.Subject
	if err := req.Fields.Apply(&subj); err != nil {
		apierr.BadRequest(w, err.Error())
		return
	}
	vendorID, err := parseUUID(req.VendorID)
	if err != nil {
		apierr.BadRequest(w, "invalid vendor_id")
		return
	}

	task := &Task{
		HouseholdID: householdID,
		Name:        req.Name,
		Description: req.Description,
		Status:      TaskStatusPending,
		DueDate:     dueDate,
		ScheduleID:  scheduleID,
		PropertyID:  subj.PropertyID,
		AssetID:     subj.AssetID,
		VehicleID:   subj.VehicleID,
		Cost:        req.Cost,
		VendorID:    vendorID,
		Notes:       req.Notes,
	}

	created, err := h.repo.CreateTask(r.Context(), task)
	if err != nil {
		apierr.DB(w, err)
		return
	}

	// Sync to calendar if the task has a due date.
	h.syncToCalendar(r.Context(), householdID, created)

	// Index for search
	h.indexTask(r.Context(), created)

	apierr.JSON(w, http.StatusCreated, map[string]any{"data": toTaskResponse(created)})
}

// UpdateTask updates an existing maintenance task.
// Only the fields present in the JSON body are applied.
// PATCH /api/v1/maintenance/tasks/:id.
func (h *Handler) UpdateTask(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	taskID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid task id")
		return
	}

	// Fetch existing task to verify it belongs to the user's household.
	existing, err := h.repo.GetTask(r.Context(), taskID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if existing == nil {
		apierr.NotFound(w, "task not found")
		return
	}
	if existing.HouseholdID.String() != claims.HouseholdID {
		apierr.Forbidden(w, "task does not belong to your household")
		return
	}
	// A linked vendor may only touch their own jobs; anyone else's task is
	// treated as not existing (#4799).
	scope, ok := h.vendorScope(w, r, claims, householdID)
	if !ok {
		return
	}
	if !ownJob(scope, existing.VendorID) {
		apierr.NotFound(w, "task not found")
		return
	}

	var req updateTaskRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	// Household role policy (#4689): a role with only update_status (a
	// vendor) may change status, completion and notes, nothing else.
	if !middleware.Can(r, auth.ResMaintenance, auth.ActWrite) {
		if !middleware.Can(r, auth.ResMaintenance, auth.ActUpdateStatus) {
			apierr.Forbidden(w, middleware.DenyMessage(claims.Role, auth.ResMaintenance, auth.ActWrite))
			return
		}
		if !req.statusOnly() {
			apierr.Forbidden(w, "the "+claims.Role+" role can only change a task's status, completed_at and notes")
			return
		}
	}

	updates := &Task{}

	if req.Name != nil {
		updates.Name = *req.Name
	}
	if req.Description != nil {
		updates.Description = req.Description
	}
	if req.Status != nil {
		ts := TaskStatus(*req.Status)
		if !ValidTaskStatus(ts) {
			apierr.BadRequest(w, "invalid status; must be one of: pending, in_progress, done, skipped")
			return
		}
		updates.Status = ts

		// Auto-set completed_at when transitioning to done.
		if ts == TaskStatusDone {
			now := time.Now()
			updates.CompletedAt = &now
		}
	}
	if req.DueDate != nil {
		dt, err := parseDate(req.DueDate)
		if err != nil {
			apierr.BadRequest(w, "invalid due_date format; use RFC3339 or YYYY-MM-DD")
			return
		}
		updates.DueDate = dt
	}
	if req.CompletedAt != nil {
		ct, err := parseDate(req.CompletedAt)
		if err != nil {
			apierr.BadRequest(w, "invalid completed_at format")
			return
		}
		updates.CompletedAt = ct
	}
	if req.Cost != nil {
		updates.Cost = req.Cost
	}
	if req.VendorID != nil {
		id, err := parseUUID(req.VendorID)
		if err != nil {
			apierr.BadRequest(w, "invalid vendor_id")
			return
		}
		updates.VendorID = id
	}
	if req.Notes != nil {
		updates.Notes = req.Notes
	}
	if req.ScheduleID != nil {
		id, err := parseUUID(req.ScheduleID)
		if err != nil {
			apierr.BadRequest(w, "invalid schedule_id")
			return
		}
		updates.ScheduleID = id
	}
	var subj *subject.Subject
	if req.Fields != (subject.Fields{}) {
		subj = &subject.Subject{PropertyID: existing.PropertyID, VehicleID: existing.VehicleID, AssetID: existing.AssetID}
		if err := req.Fields.Apply(subj); err != nil {
			apierr.BadRequest(w, err.Error())
			return
		}
	}

	updated, err := h.repo.UpdateTask(r.Context(), taskID, updates, subj)
	if err != nil {
		apierr.DB(w, err)
		return
	}
	if updated == nil {
		apierr.NotFound(w, "task not found")
		return
	}

	// Sync to calendar if the task has a due date.
	h.syncToCalendar(r.Context(), householdID, updated)

	// Index for search
	h.indexTask(r.Context(), updated)

	apierr.JSON(w, http.StatusOK, map[string]any{"data": toTaskResponse(updated)})
}

// DeleteTask removes a maintenance task.
// DELETE /api/v1/maintenance/tasks/:id
func (h *Handler) DeleteTask(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	taskID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid task id")
		return
	}

	// Delete the calendar event first so phones get a delete change; the 027
	// trigger deletes the task with it. repo.DeleteTask then removes a task
	// that had no event (and is a no-op otherwise). If the calendar step
	// fails, deleting the task still removes the event via the 038 rehome
	// trigger, only without the change row.
	if h.calSync != nil {
		if err := h.calSync.DeleteMaintenanceEvent(r.Context(), householdID, taskID); err != nil {
			slog.Warn("maintenance: failed to delete calendar event", "task_id", taskID, "error", err)
		}
	}

	if err := h.repo.DeleteTask(r.Context(), taskID, householdID); err != nil {
		apierr.InternalError(w, err)
		return
	}

	// Delete from search index
	h.deleteTaskIndex(r.Context(), taskID.String())

	w.WriteHeader(http.StatusNoContent)
}

// syncToCalendar creates or updates the all-day calendar event of a
// maintenance task that has a due date (see calendar.Repo
// UpsertMaintenanceEvent; mirrors the MCP's syncEvent). A task without a due
// date has no event and nothing is done: deleting an event would delete the
// task too (027 trigger), and a due date can't be cleared once set. Errors
// are logged but never fail the request — calendar sync is best-effort.
func (h *Handler) syncToCalendar(ctx context.Context, householdID uuid.UUID, task *Task) {
	if h.calSync == nil || task.DueDate == nil {
		return
	}
	desc := ""
	if task.Description != nil {
		desc = *task.Description
	}
	if err := h.calSync.UpsertMaintenanceEvent(ctx, householdID, task.ID, task.Name, desc, *task.DueDate); err != nil {
		slog.Warn("maintenance: failed to sync calendar event", "task_id", task.ID, "error", err)
	}
}

// ListSchedules returns all maintenance schedules for the authenticated household.
// GET /api/v1/maintenance/schedules.
func (h *Handler) ListSchedules(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	scope, ok := h.vendorScope(w, r, claims, householdID)
	if !ok {
		return
	}

	schedules, err := h.repo.ListSchedules(r.Context(), householdID, scope)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	resp := make([]scheduleResponse, 0, len(schedules))
	next, err := h.repo.NextDueBySchedule(r.Context(), householdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	for _, s := range schedules {
		resp = append(resp, withNextDue(toScheduleResponse(s), next))
	}

	apierr.JSON(w, http.StatusOK, map[string]any{"data": resp})
}

// CreateSchedule creates a new maintenance schedule for the authenticated household.
// POST /api/v1/maintenance/schedules.
func (h *Handler) CreateSchedule(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	var req createScheduleRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	if req.Name == "" {
		apierr.BadRequest(w, "name is required")
		return
	}
	if req.RRule == "" {
		apierr.BadRequest(w, "rrule is required")
		return
	}

	var subj subject.Subject
	if err := req.Fields.Apply(&subj); err != nil {
		apierr.BadRequest(w, err.Error())
		return
	}
	vendorID, err := parseUUID(req.VendorID)
	if err != nil {
		apierr.BadRequest(w, "invalid vendor_id")
		return
	}

	schedule := &Schedule{
		HouseholdID:   householdID,
		Name:          req.Name,
		Description:   req.Description,
		RRule:         req.RRule,
		EstimatedCost: req.EstimatedCost,
		PropertyID:    subj.PropertyID,
		AssetID:       subj.AssetID,
		VehicleID:     subj.VehicleID,
		VendorID:      vendorID,
	}

	created, err := h.repo.CreateSchedule(r.Context(), schedule)
	if err != nil {
		apierr.DB(w, err)
		return
	}

	// Index for search
	h.indexSchedule(r.Context(), created)

	apierr.JSON(w, http.StatusCreated, map[string]any{"data": toScheduleResponse(created)})
}

// UpdateSchedule edits a recurring schedule: its cadence (rrule), the asset it
// is about (property/asset/vehicle), its name and description, and — through
// due_date — the next date a task from it is due.
//
// WHY due_date WRITES A TASK
// maintenance_schedules stores an rrule and no date (migration 008): the dates
// a family sees are the tasks the cadence has produced, each carrying
// schedule_id. So "next due" is the earliest due_date among that schedule's
// open tasks (scheduleResponse.NextDue). Setting it here moves that task, or
// creates one when the schedule has nothing open, which is what a person
// editing "next due" on a dead schedule means. The rrule is NOT stepped from
// here — apps/mcp/internal/maintenance/task.go nextDue() does that when a task
// is completed, so an edit cannot fork the cadence.
//
// WRITE ROLE: family only (ActWrite), the same rule as every other schedule
// write. A linked vendor may edit only a schedule assigned to them (#4799):
// anyone else's is a 404, not a 403.
// PATCH /api/v1/maintenance/schedules/{id}.
func (h *Handler) UpdateSchedule(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	scheduleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid schedule id")
		return
	}

	existing, err := h.repo.GetSchedule(r.Context(), scheduleID, householdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if existing == nil {
		apierr.NotFound(w, "schedule not found")
		return
	}
	scope, ok := h.vendorScope(w, r, claims, householdID)
	if !ok {
		return
	}
	if !ownJob(scope, existing.VendorID) {
		apierr.NotFound(w, "schedule not found")
		return
	}

	var req updateScheduleRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		apierr.BadRequest(w, "invalid request body")
		return
	}

	if req.RRule != nil && *req.RRule == "" {
		apierr.BadRequest(w, "rrule cannot be empty; a schedule with no cadence is not a schedule")
		return
	}

	updates := &Schedule{}
	if req.Name != nil {
		updates.Name = *req.Name
	}
	if req.Description != nil {
		updates.Description = req.Description
	}
	if req.RRule != nil {
		updates.RRule = *req.RRule
	}
	if req.EstimatedCost != nil {
		updates.EstimatedCost = req.EstimatedCost
	}
	var subj *subject.Subject
	if req.ClearSubject {
		if req.Fields != (subject.Fields{}) {
			apierr.BadRequest(w, "clear_subject cannot be combined with a property, asset or vehicle")
			return
		}
		subj = &subject.Subject{}
	} else if req.Fields != (subject.Fields{}) {
		subj = &subject.Subject{PropertyID: existing.PropertyID, VehicleID: existing.VehicleID, AssetID: existing.AssetID}
		if err := req.Fields.Apply(subj); err != nil {
			apierr.BadRequest(w, err.Error())
			return
		}
	}

	var due *time.Time
	if req.DueDate != nil {
		due, err = parseDate(req.DueDate)
		if err != nil {
			apierr.BadRequest(w, "invalid due_date format; use YYYY-MM-DD or RFC3339")
			return
		}
	}

	updated, err := h.repo.UpdateSchedule(r.Context(), scheduleID, householdID, updates, subj)
	if err != nil && !errors.Is(err, ErrNoScheduleFields) {
		apierr.DB(w, err)
		return
	}
	if errors.Is(err, ErrNoScheduleFields) && due == nil {
		apierr.BadRequest(w, "no fields to update")
		return
	}
	if updated == nil {
		apierr.NotFound(w, "schedule not found")
		return
	}

	if due != nil {
		if err := h.setNextDue(r.Context(), householdID, updated, due); err != nil {
			apierr.DB(w, err)
			return
		}
	}

	h.indexSchedule(r.Context(), updated)

	next, err := h.repo.NextDueBySchedule(r.Context(), householdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	apierr.JSON(w, http.StatusOK, map[string]any{"data": withNextDue(toScheduleResponse(updated), next)})
}

// setNextDue writes date onto the schedule's earliest open task, or creates
// the first task from the schedule when it has none open. The task inherits
// the schedule's subject, so editing where a schedule lives also moves the
// task that carries its date.
func (h *Handler) setNextDue(ctx context.Context, householdID uuid.UUID, s *Schedule, date *time.Time) error {
	open, err := h.repo.OpenTaskForSchedule(ctx, householdID, s.ID)
	if err != nil {
		return err
	}
	if open != nil {
		updated, err := h.repo.UpdateTask(ctx, open.ID, &Task{DueDate: date}, nil)
		if err != nil {
			return err
		}
		if updated != nil {
			h.syncToCalendar(ctx, householdID, updated)
			h.indexTask(ctx, updated)
		}
		return nil
	}

	task := &Task{
		HouseholdID: householdID,
		ScheduleID:  &s.ID,
		PropertyID:  s.PropertyID,
		AssetID:     s.AssetID,
		VehicleID:   s.VehicleID,
		Name:        s.Name,
		Description: s.Description,
		Status:      TaskStatusPending,
		DueDate:     date,
		VendorID:    s.VendorID,
	}
	created, err := h.repo.CreateTask(ctx, task)
	if err != nil {
		return err
	}
	h.syncToCalendar(ctx, householdID, created)
	h.indexTask(ctx, created)
	return nil
}

// CreateTaskFromSchedule turns a schedule into a task now — the "do the next
// one" action, and how a family starts a cadence that has never run.
//
// The task copies the schedule's name, description, subject and vendor (the
// one-subject rule the schedule already satisfies), and its due date is
// due_date from the body when given, otherwise the schedule's current next_due,
// otherwise today in the household's eyes is left to the client: the API takes
// a date rather than reading a clock, so a task made at 23:50 is not filed on
// tomorrow's date by a server in another zone.
//
// schedule_id is set, so completing the task makes the next one from the
// cadence (apps/mcp/internal/maintenance/task.go nextDue). Duplicates are
// allowed on purpose: "also do the gutters this week" is a real request, and
// the board groups by date.
//
// PATCH role model: ActWrite (family).
// POST /api/v1/maintenance/schedules/{id}/tasks.
func (h *Handler) CreateTaskFromSchedule(w http.ResponseWriter, r *http.Request) {
	claims := middleware.ClaimsFromContext(r.Context())
	if claims == nil {
		apierr.Forbidden(w, "authentication required")
		return
	}

	householdID, err := uuid.Parse(claims.HouseholdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}

	scheduleID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		apierr.BadRequest(w, "invalid schedule id")
		return
	}

	schedule, err := h.repo.GetSchedule(r.Context(), scheduleID, householdID)
	if err != nil {
		apierr.InternalError(w, err)
		return
	}
	if schedule == nil {
		apierr.NotFound(w, "schedule not found")
		return
	}
	scope, ok := h.vendorScope(w, r, claims, householdID)
	if !ok {
		return
	}
	if !ownJob(scope, schedule.VendorID) {
		apierr.NotFound(w, "schedule not found")
		return
	}

	var req createTaskRequest
	// An empty body is fine: the task then inherits everything.
	if r.ContentLength > 0 {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			apierr.BadRequest(w, "invalid request body")
			return
		}
	}
	// A task from a schedule must not carry a subject: the schedule's is the
	// truth, and letting the body override it would put the gutters on the van.
	if req.Fields != (subject.Fields{}) {
		apierr.BadRequest(w, "a task created from a schedule takes the schedule's property, asset and vehicle")
		return
	}

	due, err := parseDate(req.DueDate)
	if err != nil {
		apierr.BadRequest(w, "invalid due_date format; use YYYY-MM-DD or RFC3339")
		return
	}
	if due == nil {
		next, err := h.repo.NextDueBySchedule(r.Context(), householdID)
		if err != nil {
			apierr.InternalError(w, err)
			return
		}
		if d, ok := next[schedule.ID]; ok {
			due = &d
		}
	}

	name := schedule.Name
	if req.Name != "" {
		name = req.Name
	}

	task := &Task{
		HouseholdID: householdID,
		ScheduleID:  &schedule.ID,
		PropertyID:  schedule.PropertyID,
		AssetID:     schedule.AssetID,
		VehicleID:   schedule.VehicleID,
		Name:        name,
		Description: schedule.Description,
		Status:      TaskStatusPending,
		DueDate:     due,
		VendorID:    schedule.VendorID,
	}
	created, err := h.repo.CreateTask(r.Context(), task)
	if err != nil {
		apierr.DB(w, err)
		return
	}

	h.syncToCalendar(r.Context(), householdID, created)
	h.indexTask(r.Context(), created)

	apierr.JSON(w, http.StatusCreated, map[string]any{"data": toTaskResponse(created)})
}
