package property

// #6025: a room could be created but never renamed or deleted over the web
// API — room_delete and property_update rename_rooms existed only as MCP
// tools. These cover the two new routes, and the promise the UI makes before
// the delete: the things in a deleted room are KEPT and stay in the property,
// so the confirmation can say so truthfully.
//
// Like the rest of this file's tests they need a real Postgres with every
// migration applied (TEST_DATABASE_URL) and skip without it.

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"home-os/api/internal/auth"
	"home-os/api/internal/middleware"
)

// roomFixture is a family with one property house, one room "Kitchen" in it and
// one thing in that room.
type roomFixture struct {
	pool      *pgxpool.Pool
	router    http.Handler
	household string
	property  string
	room      string
	asset     string
}

func setupRoom(t *testing.T) *roomFixture {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping integration test")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	require.NoError(t, err)
	t.Cleanup(pool.Close)

	var hid string
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO households (name) VALUES ('Room actions') RETURNING id::text`).Scan(&hid))
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM households WHERE id = $1`, hid)
	})

	var pid string
	require.NoError(t, pool.QueryRow(ctx, `INSERT INTO properties (household_id, name)
		VALUES ($1, 'Main Residence') RETURNING id::text`, hid).Scan(&pid))

	// household_id is written explicitly: rooms.household_id is NOT NULL since
	// 056 and rooms_set_household() would set it anyway.
	var rid string
	require.NoError(t, pool.QueryRow(ctx, `INSERT INTO rooms (household_id, property_id, name, floor)
		VALUES ($1, $2, 'Kitchen', 0) RETURNING id::text`, hid, pid).Scan(&rid))

	var aid string
	require.NoError(t, pool.QueryRow(ctx, `INSERT INTO assets (household_id, property_id, room_id, name)
		VALUES ($1, $2, $3, 'Fridge') RETURNING id::text`, hid, pid, rid).Scan(&aid))

	f := &roomFixture{pool: pool, household: hid, property: pid, room: rid, asset: aid}
	f.router = roomRouter(pool)
	return f
}

// roomRouter mounts the room routes with claims taken from headers, the way
// setupProperty's router does for the read tests.
func roomRouter(pool *pgxpool.Pool) http.Handler {
	h := NewHandler(NewRepo(pool))
	r := chi.NewRouter()
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			c := &auth.Claims{
				HouseholdID: req.Header.Get("X-Test-Household"),
				Role:        req.Header.Get("X-Test-Role"),
			}
			next.ServeHTTP(w, req.WithContext(middleware.WithClaims(req.Context(), c)))
		})
	})
	r.Put("/api/v1/properties/{id}/rooms/{roomId}", h.UpdateRoom)
	r.Delete("/api/v1/properties/{id}/rooms/{roomId}", h.DeleteRoom)
	return r
}

func (f *roomFixture) do(t *testing.T, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		require.NoError(t, json.NewEncoder(&buf).Encode(body))
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("X-Test-Household", f.household)
	req.Header.Set("X-Test-Role", auth.RoleOwner)
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	var out map[string]any
	if rec.Body.Len() > 0 {
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	}
	return rec.Code, out
}

func (f *roomFixture) roomName(t *testing.T) string {
	t.Helper()
	var name string
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT name FROM rooms WHERE id = $1`, f.room).Scan(&name))
	return name
}

// TestRoomRename renames the room and keeps everything the request did not
// name: the floor stays 0 when only the name is sent, and a blank name is
// refused rather than wiping the room's name.
func TestRoomRename(t *testing.T) {
	f := setupRoom(t)
	path := "/api/v1/properties/" + f.property + "/rooms/" + f.room

	code, body := f.do(t, http.MethodPut, path, map[string]any{"name": "  Scullery  "})
	assert.Equal(t, http.StatusOK, code, body)
	assert.Equal(t, "Scullery", f.roomName(t), "the name is trimmed and saved")

	var floor *int
	var notes *string
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT floor, notes FROM rooms WHERE id = $1`, f.room).Scan(&floor, &notes))
	require.NotNil(t, floor)
	assert.Equal(t, 0, *floor, "a request that does not name the floor leaves it alone")

	code, _ = f.do(t, http.MethodPut, path, map[string]any{"name": "   "})
	assert.Equal(t, http.StatusBadRequest, code, "a blank name is refused")
	assert.Equal(t, "Scullery", f.roomName(t), "and the stored name is untouched")
}

// TestRoomRenameClearsFloorWithNull: floor is cleared by JSON null but kept
// when the key is absent — the reason updateRoomRequest tracks presence.
func TestRoomRenameClearsFloorWithNull(t *testing.T) {
	f := setupRoom(t)
	path := "/api/v1/properties/" + f.property + "/rooms/" + f.room

	code, body := f.do(t, http.MethodPut, path, map[string]any{"floor": nil})
	require.Equal(t, http.StatusOK, code, body)

	var floor *int
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT floor FROM rooms WHERE id = $1`, f.room).Scan(&floor))
	assert.Nil(t, floor, "an explicit null clears the floor")
}

// TestRoomRenameIsScoped: a room id from another property (or another family,
// which is what the household scope is for) answers 404 and changes nothing.
func TestRoomRenameIsScoped(t *testing.T) {
	f := setupRoom(t)
	otherProperty := uuid.New().String()
	code, _ := f.do(t, http.MethodPut,
		"/api/v1/properties/"+otherProperty+"/rooms/"+f.room, map[string]any{"name": "Hijacked"})
	assert.Equal(t, http.StatusNotFound, code)
	assert.Equal(t, "Kitchen", f.roomName(t))

	code, _ = f.do(t, http.MethodDelete,
		"/api/v1/properties/"+otherProperty+"/rooms/"+f.room+"?confirm=true", nil)
	assert.Equal(t, http.StatusNotFound, code)
	assert.Equal(t, "Kitchen", f.roomName(t), "a wrong property deletes nothing")
}

// TestRoomDeleteKeepsItsAssets is the promise the UI makes before the delete:
// the room goes, the thing stays in the property and is simply no longer in a
// room (assets.room_id ON DELETE SET NULL, and assets_derive_property() leaves
// property_id alone once room_id is null).
func TestRoomDeleteKeepsItsAssets(t *testing.T) {
	f := setupRoom(t)
	path := "/api/v1/properties/" + f.property + "/rooms/" + f.room

	// Without confirm the route refuses and says what is kept.
	code, body := f.do(t, http.MethodDelete, path, nil)
	require.Equal(t, http.StatusConflict, code, body)
	errBody, _ := body["error"].(map[string]any)
	require.NotNil(t, errBody)
	assert.Equal(t, "CONFIRM_REQUIRED", errBody["code"])
	assert.Contains(t, errBody["message"], "keeps its 1 asset(s) in the property")
	assert.Equal(t, float64(1), body["asset_count"])

	var rooms int
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM rooms WHERE id = $1`, f.room).Scan(&rooms))
	assert.Equal(t, 1, rooms, "the unconfirmed delete changed nothing")

	code, body = f.do(t, http.MethodDelete, path+"?confirm=true", nil)
	require.Equal(t, http.StatusOK, code, body)
	data, _ := body["data"].(map[string]any)
	require.NotNil(t, data)
	assert.Equal(t, true, data["deleted"])
	assert.Equal(t, float64(1), data["assets_kept"])

	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM rooms WHERE id = $1`, f.room).Scan(&rooms))
	assert.Equal(t, 0, rooms, "the room is gone")

	// The thing is still there, still in the property, and out of a room.
	var roomID *string
	var propertyID string
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT room_id::text, property_id::text FROM assets WHERE id = $1`, f.asset,
	).Scan(&roomID, &propertyID))
	assert.Nil(t, roomID, "the asset's room_id is cleared, not the asset")
	assert.Equal(t, f.property, propertyID, "and its property is unchanged, so it shows in the property")

	var assetsInProperty int
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM assets WHERE property_id = $1`, f.property).Scan(&assetsInProperty))
	assert.Equal(t, 1, assetsInProperty, "the property still has its thing")
}

// TestRoomDeleteEmptyNeedsNoConfirm mirrors DeleteProperty: an empty room goes
// without a confirm, but the response still reports zero assets kept.
func TestRoomDeleteEmptyNeedsNoConfirm(t *testing.T) {
	f := setupRoom(t)
	// Take the thing out of the room first.
	_, err := f.pool.Exec(context.Background(),
		`UPDATE assets SET room_id = NULL WHERE id = $1`, f.asset)
	require.NoError(t, err)

	code, body := f.do(t, http.MethodDelete,
		"/api/v1/properties/"+f.property+"/rooms/"+f.room, nil)
	require.Equal(t, http.StatusOK, code, body)
	data, _ := body["data"].(map[string]any)
	require.NotNil(t, data)
	assert.Equal(t, float64(0), data["assets_kept"])
}
