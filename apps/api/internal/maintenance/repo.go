package maintenance

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"home-os/api/internal/subject"
)

// Repo provides read/write access to the maintenance_schedules and
// maintenance_tasks tables using a pgx connection pool.
type Repo struct {
	pool *pgxpool.Pool
}

// NewRepo creates a new maintenance repository backed by the given connection pool.
func NewRepo(pool *pgxpool.Pool) *Repo {
	return &Repo{pool: pool}
}

// ListTasks returns all maintenance tasks for a household, optionally filtered by
// status and/or property_id. The property filter includes tasks about that
// property's assets, because the database derives property_id from asset_id
// (migration 038). Results are ordered by due_date ascending (nulls last)
// followed by created_at. A non-nil vendorID (a linked vendor's scope, see
// LinkedVendor) keeps only tasks assigned to that vendor.
func (r *Repo) ListTasks(ctx context.Context, householdID uuid.UUID, status *TaskStatus, propertyID, vendorID *uuid.UUID) ([]*Task, error) {
	var clauses []string
	args := []any{householdID}
	argIdx := 2

	if status != nil && *status != "" {
		clauses = append(clauses, fmt.Sprintf("AND status = $%d", argIdx))
		args = append(args, string(*status))
		argIdx++
	}

	if propertyID != nil {
		clauses = append(clauses, fmt.Sprintf("AND property_id = $%d", argIdx))
		args = append(args, *propertyID)
		argIdx++
	}

	if vendorID != nil {
		clauses = append(clauses, fmt.Sprintf("AND vendor_id = $%d", argIdx))
		args = append(args, *vendorID)
		argIdx++
	}

	query := fmt.Sprintf(
		`SELECT id, household_id, schedule_id, property_id, asset_id, vehicle_id,
		        name, description, status, due_date, completed_at, cost,
		        vendor_id, notes, created_at, updated_at
		 FROM maintenance_tasks
		 WHERE household_id = $1 %s
		 ORDER BY due_date ASC NULLS LAST, created_at DESC`,
		strings.Join(clauses, " "),
	)

	rows, err := r.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("list tasks: %w", err)
	}
	defer rows.Close()

	tasks, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByPos[Task])
	if err != nil {
		return nil, fmt.Errorf("collect tasks: %w", err)
	}
	return tasks, nil
}

// GetTask returns a single maintenance task by ID. Returns nil if not found.
func (r *Repo) GetTask(ctx context.Context, id uuid.UUID) (*Task, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, household_id, schedule_id, property_id, asset_id, vehicle_id,
		        name, description, status, due_date, completed_at, cost,
		        vendor_id, notes, created_at, updated_at
		 FROM maintenance_tasks WHERE id = $1`,
		id,
	)
	if err != nil {
		return nil, fmt.Errorf("get task: %w", err)
	}
	defer rows.Close()

	task, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Task])
	if err != nil {
		if pgx.ErrNoRows == err {
			return nil, nil
		}
		return nil, fmt.Errorf("collect task: %w", err)
	}
	return task, nil
}

// CreateTask inserts a new maintenance task and returns the created record.
func (r *Repo) CreateTask(ctx context.Context, t *Task) (*Task, error) {
	rows, err := r.pool.Query(ctx,
		`INSERT INTO maintenance_tasks (household_id, schedule_id, property_id, asset_id, vehicle_id,
		        name, description, status, due_date, cost, vendor_id, notes)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
		 RETURNING id, household_id, schedule_id, property_id, asset_id, vehicle_id,
		           name, description, status, due_date, completed_at, cost,
		           vendor_id, notes, created_at, updated_at`,
		t.HouseholdID, t.ScheduleID, t.PropertyID, t.AssetID, t.VehicleID,
		t.Name, t.Description, t.Status, t.DueDate, t.Cost, t.VendorID, t.Notes,
	)
	if err != nil {
		return nil, fmt.Errorf("create task: %w", err)
	}
	defer rows.Close()

	task, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Task])
	if err != nil {
		return nil, fmt.Errorf("collect created task: %w", err)
	}
	return task, nil
}

// UpdateTask updates fields on an existing maintenance task identified by id.
// Only non-nil fields in the provided task are applied. When subj is non-nil
// all three subject columns are written from it (NULLs included), so a task
// can move from a property to a vehicle without ever holding both.
// Returns the updated record.
func (r *Repo) UpdateTask(ctx context.Context, id uuid.UUID, updates *Task, subj *subject.Subject) (*Task, error) {
	var sets []string
	args := []any{id}
	argIdx := 2

	if updates.Name != "" {
		sets = append(sets, fmt.Sprintf("name = $%d", argIdx))
		args = append(args, updates.Name)
		argIdx++
	}
	if updates.Description != nil {
		sets = append(sets, fmt.Sprintf("description = $%d", argIdx))
		args = append(args, *updates.Description)
		argIdx++
	}
	if updates.Status != "" {
		sets = append(sets, fmt.Sprintf("status = $%d", argIdx))
		args = append(args, string(updates.Status))
		argIdx++
	}
	if updates.DueDate != nil {
		sets = append(sets, fmt.Sprintf("due_date = $%d", argIdx))
		args = append(args, *updates.DueDate)
		argIdx++
	}
	if updates.CompletedAt != nil {
		sets = append(sets, fmt.Sprintf("completed_at = $%d", argIdx))
		args = append(args, *updates.CompletedAt)
		argIdx++
	}
	if updates.Cost != nil {
		sets = append(sets, fmt.Sprintf("cost = $%d", argIdx))
		args = append(args, *updates.Cost)
		argIdx++
	}
	if updates.VendorID != nil {
		sets = append(sets, fmt.Sprintf("vendor_id = $%d", argIdx))
		args = append(args, *updates.VendorID)
		argIdx++
	}
	if updates.Notes != nil {
		sets = append(sets, fmt.Sprintf("notes = $%d", argIdx))
		args = append(args, *updates.Notes)
		argIdx++
	}
	if updates.ScheduleID != nil {
		sets = append(sets, fmt.Sprintf("schedule_id = $%d", argIdx))
		args = append(args, *updates.ScheduleID)
		argIdx++
	}
	if subj != nil {
		sets = append(sets, fmt.Sprintf("property_id = $%d, asset_id = $%d, vehicle_id = $%d", argIdx, argIdx+1, argIdx+2))
		args = append(args, subj.PropertyID, subj.AssetID, subj.VehicleID)
		argIdx += 3
	}

	if len(sets) == 0 {
		return nil, fmt.Errorf("update task: no fields to update")
	}

	sets = append(sets, "updated_at = NOW()")

	query := fmt.Sprintf(
		`UPDATE maintenance_tasks SET %s WHERE id = $1
		 RETURNING id, household_id, schedule_id, property_id, asset_id, vehicle_id,
		           name, description, status, due_date, completed_at, cost,
		           vendor_id, notes, created_at, updated_at`,
		strings.Join(sets, ", "),
	)

	rows, err := r.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("update task: %w", err)
	}
	defer rows.Close()

	task, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Task])
	if err != nil {
		if pgx.ErrNoRows == err {
			return nil, nil
		}
		return nil, fmt.Errorf("collect updated task: %w", err)
	}
	return task, nil
}

// DeleteTask removes a maintenance task by id, scoped to the household.
func (r *Repo) DeleteTask(ctx context.Context, id, householdID uuid.UUID) error {
	_, err := r.pool.Exec(ctx,
		`DELETE FROM maintenance_tasks WHERE id = $1 AND household_id = $2`,
		id, householdID,
	)
	if err != nil {
		return fmt.Errorf("delete task: %w", err)
	}
	return nil
}

// ListSchedules returns all maintenance schedules for a household; a
// non-nil vendorID (a linked vendor's scope) keeps only that vendor's.
func (r *Repo) ListSchedules(ctx context.Context, householdID uuid.UUID, vendorID *uuid.UUID) ([]*Schedule, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, household_id, property_id, asset_id, vehicle_id,
		        name, description, rrule, estimated_cost, vendor_id,
		        created_at, updated_at
		 FROM maintenance_schedules
		 WHERE household_id = $1 AND ($2::uuid IS NULL OR vendor_id = $2)
		 ORDER BY name ASC`,
		householdID, vendorID,
	)
	if err != nil {
		return nil, fmt.Errorf("list schedules: %w", err)
	}
	defer rows.Close()

	schedules, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByPos[Schedule])
	if err != nil {
		return nil, fmt.Errorf("collect schedules: %w", err)
	}
	return schedules, nil
}

// GetSchedule returns one schedule by id, or nil when it is not in that
// household (a caller in another family gets the same answer as a missing
// row, so an id cannot be walked across families).
func (r *Repo) GetSchedule(ctx context.Context, id, householdID uuid.UUID) (*Schedule, error) {
	schedules, err := r.pool.Query(ctx,
		`SELECT id, household_id, property_id, asset_id, vehicle_id,
		        name, description, rrule, estimated_cost, vendor_id,
		        created_at, updated_at
		 FROM maintenance_schedules
		 WHERE id = $1 AND household_id = $2`,
		id, householdID,
	)
	if err != nil {
		return nil, fmt.Errorf("get schedule: %w", err)
	}
	defer schedules.Close()

	s, err := pgx.CollectOneRow(schedules, pgx.RowToAddrOfStructByPos[Schedule])
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("collect schedule: %w", err)
	}
	return s, nil
}

// UpdateSchedule applies the non-nil fields of updates to the schedule and
// returns the stored row, or nil when no such row is in the household.
// subj, when non-nil, rewrites all three subject columns (NULLs included), so
// moving a schedule from a furnace to the house is a single field change.
func (r *Repo) UpdateSchedule(ctx context.Context, id, householdID uuid.UUID, u *Schedule, subj *subject.Subject) (*Schedule, error) {
	var sets []string
	args := []any{id, householdID}
	argIdx := 3

	add := func(expr string, v any) {
		sets = append(sets, fmt.Sprintf(expr, argIdx))
		args = append(args, v)
		argIdx++
	}

	if u.Name != "" {
		add("name = $%d", u.Name)
	}
	if u.Description != nil {
		// An empty string clears the description: the edit form sends ""
		// when a person empties the box, and pointing is not a value.
		var v *string
		if *u.Description != "" {
			v = u.Description
		}
		add("description = $%d", v)
	}
	if u.RRule != "" {
		add("rrule = $%d", u.RRule)
	}
	if u.EstimatedCost != nil {
		add("estimated_cost = $%d", *u.EstimatedCost)
	}
	if u.VendorID != nil {
		add("vendor_id = $%d", *u.VendorID)
	}
	if subj != nil {
		sets = append(sets, fmt.Sprintf("property_id = $%d, asset_id = $%d, vehicle_id = $%d", argIdx, argIdx+1, argIdx+2))
		args = append(args, subj.PropertyID, subj.AssetID, subj.VehicleID)
		argIdx += 3
	}

	if len(sets) == 0 {
		return nil, ErrNoScheduleFields
	}

	sets = append(sets, "updated_at = NOW()")
	query := fmt.Sprintf(
		`UPDATE maintenance_schedules SET %s
		 WHERE id = $1 AND household_id = $2
		 RETURNING id, household_id, property_id, asset_id, vehicle_id,
		           name, description, rrule, estimated_cost, vendor_id,
		           created_at, updated_at`,
		strings.Join(sets, ", "),
	)

	rows, err := r.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("update schedule: %w", err)
	}
	defer rows.Close()

	s, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Schedule])
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("collect updated schedule: %w", err)
	}
	return s, nil
}

// ErrNoScheduleFields is returned when an update names nothing to change.
var ErrNoScheduleFields = errors.New("update schedule: no fields to update")

// NextDueBySchedule returns, per schedule id, the earliest due date among that
// schedule's still-open tasks (pending or in progress).
//
// This is the schedule's real "next due": maintenance_schedules has no
// next_due column on purpose (migration 008), because the cadence is an rrule
// and the dates that matter are the tasks it has already produced. A schedule
// with nothing open (never started, or all done/skipped) is absent from the
// map, and the UI shows "nothing scheduled" rather than inventing a date.
func (r *Repo) NextDueBySchedule(ctx context.Context, householdID uuid.UUID) (map[uuid.UUID]time.Time, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT schedule_id, MIN(due_date)
		 FROM maintenance_tasks
		 WHERE household_id = $1 AND schedule_id IS NOT NULL
		   AND due_date IS NOT NULL AND status IN ('pending', 'in_progress')
		 GROUP BY schedule_id`,
		householdID,
	)
	if err != nil {
		return nil, fmt.Errorf("next due by schedule: %w", err)
	}
	defer rows.Close()

	out := map[uuid.UUID]time.Time{}
	for rows.Next() {
		var id uuid.UUID
		var due time.Time
		if err := rows.Scan(&id, &due); err != nil {
			return nil, fmt.Errorf("scan next due: %w", err)
		}
		out[id] = due
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("next due by schedule: %w", err)
	}
	return out, nil
}

// OpenTaskForSchedule returns the earliest-due open (pending or in progress)
// task carrying scheduleID, or nil when the schedule has none open.
func (r *Repo) OpenTaskForSchedule(ctx context.Context, householdID, scheduleID uuid.UUID) (*Task, error) {
	rows, err := r.pool.Query(ctx,
		`SELECT id, household_id, schedule_id, property_id, asset_id, vehicle_id,
		        name, description, status, due_date, completed_at, cost,
		        vendor_id, notes, created_at, updated_at
		 FROM maintenance_tasks
		 WHERE household_id = $1 AND schedule_id = $2
		   AND status IN ('pending', 'in_progress')
		 ORDER BY due_date ASC NULLS LAST, created_at ASC
		 LIMIT 1`,
		householdID, scheduleID,
	)
	if err != nil {
		return nil, fmt.Errorf("open task for schedule: %w", err)
	}
	defer rows.Close()

	t, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Task])
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("collect open task for schedule: %w", err)
	}
	return t, nil
}

// CreateSchedule inserts a new maintenance schedule and returns the created record.
func (r *Repo) CreateSchedule(ctx context.Context, s *Schedule) (*Schedule, error) {
	rows, err := r.pool.Query(ctx,
		`INSERT INTO maintenance_schedules (household_id, property_id, asset_id, vehicle_id,
		        name, description, rrule, estimated_cost, vendor_id)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 RETURNING id, household_id, property_id, asset_id, vehicle_id,
		           name, description, rrule, estimated_cost, vendor_id,
		           created_at, updated_at`,
		s.HouseholdID, s.PropertyID, s.AssetID, s.VehicleID,
		s.Name, s.Description, s.RRule, s.EstimatedCost, s.VendorID,
	)
	if err != nil {
		return nil, fmt.Errorf("create schedule: %w", err)
	}
	defer rows.Close()

	schedule, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[Schedule])
	if err != nil {
		return nil, fmt.Errorf("collect created schedule: %w", err)
	}
	return schedule, nil
}

// LinkedVendor returns the vendors row userID's vendor membership in
// householdID is linked to (memberships.vendor_id, #4799), or nil when the
// member is not a vendor or is an unlinked vendor. A linked vendor sees and
// updates only maintenance tasks and schedules with that vendor_id; an
// unlinked one keeps seeing every job (role policy decision, KB
// decisions/2026-11-15-role-policy.md). ErrNotMember when userID has no
// membership there, so callers fail closed.
func (r *Repo) LinkedVendor(ctx context.Context, householdID, userID uuid.UUID) (*uuid.UUID, error) {
	var vendorID *uuid.UUID
	err := r.pool.QueryRow(ctx,
		`SELECT CASE WHEN role = 'vendor' THEN vendor_id END
		 FROM memberships WHERE household_id = $1 AND user_id = $2`,
		householdID, userID,
	).Scan(&vendorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotMember
	}
	if err != nil {
		return nil, fmt.Errorf("linked vendor: %w", err)
	}
	return vendorID, nil
}

// ErrNotMember is returned by LinkedVendor for a user without a membership.
var ErrNotMember = errors.New("not a member of this household")
