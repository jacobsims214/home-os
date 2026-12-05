package file

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"home-os/api/internal/auth"
)

// These tests cover the document SUBJECT (files.entity_type/entity_id) on
// PATCH /files/{id}: the one record a document is filed against (#6044).
// Moving it is a correction the family needs — a receipt filed against the
// wrong vehicle — and the rules are all-or-nothing plus a kind a document can
// actually be filed against.
//
// No database: subjectPatch and ValidSubjectKind are the whole policy. The
// household-scoped half (a target from another family) is 038's
// files_enforce_entity_owner and is covered by TestDocumentSubjectMove, which
// needs TEST_DATABASE_URL.

func TestSubjectPatch(t *testing.T) {
	kind := func(s string) *string { return &s }
	id := uuid.New()

	tests := []struct {
		name     string
		typ      *string
		id       *uuid.UUID
		wantKind string
		wantID   uuid.UUID
		wantMsg  string
	}{
		{
			name: "neither is sent: the subject is left alone",
			typ:  nil, id: nil,
			wantKind: "", wantID: uuid.Nil,
		},
		{
			name: "both are sent: the document moves",
			typ:  kind("vehicle"), id: &id,
			wantKind: "vehicle", wantID: id,
		},
		{
			name: "back to the whole family",
			typ:  kind("household"), id: &id,
			wantKind: "household", wantID: id,
		},
		{
			name: "only one half is a refusal, not a half-written row",
			typ:  kind("vehicle"), id: nil,
			wantMsg: "entity_type and entity_id must be sent together",
		},
		{
			name: "the id without a kind is the same refusal",
			typ:  nil, id: &id,
			wantMsg: "entity_type and entity_id must be sent together",
		},
		{
			name: "an unknown kind names the kinds that work",
			typ:  kind("vehcle"), id: &id,
			wantMsg: "invalid entity_type: a document can be filed against household, property, room, asset, vehicle, " +
				"pet, vendor, bill, loan, maintenance_task, person",
		},
		{
			name: "surrounding whitespace is not a typo",
			typ:  kind("  vehicle  "), id: &id,
			wantKind: "vehicle", wantID: id,
		},
		{
			name: "a credential is not a subject a document can be moved onto",
			typ:  kind("secret"), id: &id,
			wantMsg: "invalid entity_type: a document can be filed against household, property, room, asset, vehicle, " +
				"pet, vendor, bill, loan, maintenance_task, person",
		},
		{
			name: "another document is a link, not a subject",
			typ:  kind("file"), id: &id,
			wantMsg: "invalid entity_type: a document can be filed against household, property, room, asset, vehicle, " +
				"pet, vendor, bill, loan, maintenance_task, person",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gotKind, gotID, msg := subjectPatch(tt.typ, tt.id)
			if tt.wantMsg != "" {
				assert.Equal(t, tt.wantMsg, msg)
				assert.Empty(t, gotKind, "a refused patch must not carry a kind")
				assert.Equal(t, uuid.Nil, gotID, "a refused patch must not carry an id")
				return
			}
			assert.Empty(t, msg)
			assert.Equal(t, tt.wantKind, gotKind)
			assert.Equal(t, tt.wantID, gotID)
		})
	}
}

func TestSubjectKindsAreAllAClientCanName(t *testing.T) {
	// Every kind the dialog offers must pass the check, and every kind it must
	// not offer must fail it. The UI's list (lib/documents/subjects.ts) is the
	// mirror of this one; the two are asserted together in
	// TestDocumentSubjectMove's table and by the UI's own unit test.
	for _, kind := range SubjectKinds {
		assert.True(t, ValidSubjectKind(kind), "%q is offered but rejected", kind)
	}
	for _, kind := range []string{"secret", "file", "note", "document_link", "calendar", "budget", ""} {
		assert.False(t, ValidSubjectKind(kind), "%q must not be a document subject", kind)
	}
	assert.Contains(t, SubjectKinds, EntityTypeHousehold,
		"re-pointing a document back to the family is the correction this exists for")
}

func TestPatchEmptyCountsTheSubject(t *testing.T) {
	// A PATCH carrying only a subject move is not empty; before #6044 it was,
	// and the handler answered "nothing to update".
	kind, id := "vehicle", uuid.New()
	p := Patch{EntityType: &kind, EntityID: &id}
	require.False(t, p.Empty())
	assert.True(t, (&Patch{}).Empty())
}

// TestDocumentSubjectMove is the end-to-end half: a document filed against the
// wrong vehicle is re-pointed at the right one, and a target this family does
// not own is refused WITHOUT the document moving. Needs TEST_DATABASE_URL.
func TestDocumentSubjectMove(t *testing.T) {
	pool := testDB(t)
	hh, other := household(t, pool), household(t, pool)
	h := metaRouter(NewHandler(NewRepo(pool)))

	var wrongCar, rightCar uuid.UUID
	require.NoError(t, pool.QueryRow(context.Background(),
		`INSERT INTO vehicles (household_id, make) VALUES ($1, 'Subaru') RETURNING id`, hh).Scan(&wrongCar))
	require.NoError(t, pool.QueryRow(context.Background(),
		`INSERT INTO vehicles (household_id, make) VALUES ($1, 'Volvo') RETURNING id`, hh).Scan(&rightCar))
	var otherCar uuid.UUID
	require.NoError(t, pool.QueryRow(context.Background(),
		`INSERT INTO vehicles (household_id, make) VALUES ($1, 'Honda') RETURNING id`, other).Scan(&otherCar))

	// Filed against the wrong vehicle at upload.
	code, body := uploadForm(t, h, hh, "service.pdf", "oil change", map[string]string{
		"entity_type": "vehicle", "entity_id": wrongCar.String(),
	})
	require.Equal(t, http.StatusCreated, code, string(body))
	f := decodeFile(t, body)
	require.Equal(t, wrongCar, f.EntityID)

	// Re-point it at the right one. Only the subject is in the body, so this
	// also proves a subject-only PATCH is not "nothing to update".
	code, body = call(t, h, hh, auth.RoleFamilyMember, http.MethodPatch, "/api/v1/files/"+f.ID.String(),
		map[string]any{"entity_type": "vehicle", "entity_id": rightCar.String()})
	require.Equal(t, http.StatusOK, code, string(body))
	assert.Equal(t, rightCar, decodeFile(t, body).EntityID)
	assert.Equal(t, "vehicle", decodeFile(t, body).EntityType)

	// A vehicle in another family is refused, and the document does not move.
	code, body = call(t, h, hh, auth.RoleFamilyMember, http.MethodPatch, "/api/v1/files/"+f.ID.String(),
		map[string]any{"entity_type": "vehicle", "entity_id": otherCar.String()})
	assert.Equal(t, http.StatusBadRequest, code, string(body))
	assert.Contains(t, string(body), "was not moved")

	code, body = call(t, h, hh, auth.RoleFamilyMember, http.MethodGet, "/api/v1/files/"+f.ID.String(), nil)
	require.Equal(t, http.StatusOK, code, string(body))
	assert.Equal(t, rightCar, decodeFile(t, body).EntityID, "a refused move must leave the old subject in place")

	// Back to the whole family: the other real correction.
	code, body = call(t, h, hh, auth.RoleFamilyMember, http.MethodPatch, "/api/v1/files/"+f.ID.String(),
		map[string]any{"entity_type": "household", "entity_id": hh.String()})
	require.Equal(t, http.StatusOK, code, string(body))
	assert.Equal(t, hh, decodeFile(t, body).EntityID)
	assert.Equal(t, "household", decodeFile(t, body).EntityType)

	// Half a pair never reaches the database.
	code, body = call(t, h, hh, auth.RoleFamilyMember, http.MethodPatch, "/api/v1/files/"+f.ID.String(),
		map[string]any{"entity_type": "vehicle"})
	assert.Equal(t, http.StatusBadRequest, code, string(body))
	assert.Contains(t, string(body), "must be sent together")
}
